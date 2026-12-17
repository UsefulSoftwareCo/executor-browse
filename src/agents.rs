//! Scoped agent access: bearer tokens for MCP clients, each limited to a set of identities (vaults)
//! (`["*"]` = all), plus a device-code style approval flow for agents that ask for access.

use anyhow::{Result, ensure};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    crypto::{random_token, secret_hash},
    sync::{
        Ctx, StoreEvent, SyncStore, bad_request, conflict, not_found, now_ms, validate_vault_id,
    },
};

pub const ALL_VAULTS: &str = "*";
const PAGE_SIZE: usize = 50;
const REQUEST_TTL_MS: i64 = 10 * 60 * 1000;
const MAX_PENDING_REQUESTS: i64 = 20;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentClient {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    pub scope: String,
    pub vault_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRequest {
    pub request_id: String,
    pub client_name: String,
    pub requested_at: i64,
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redirect_uri: Option<String>,
    pub vault_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAccess {
    pub clients: Vec<AgentClient>,
    pub pending: Vec<AgentRequest>,
    pub total: usize,
    pub offset: usize,
    pub has_more: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedToken {
    pub client_id: String,
    pub name: String,
    pub token: String,
    pub created_at: i64,
    pub vault_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewAgentRequest {
    pub request_id: String,
    pub poll_secret: String,
    pub expires_at: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPoll {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vault_ids: Option<Vec<String>>,
}

/// Who is calling: the local control token, a scoped agent token, or a paired peer.
#[derive(Clone, Debug)]
pub enum Principal {
    Control,
    Agent(AgentScope),
    /// A paired device, limited to the one vault its session is granted for in `peer_vaults`.
    Peer {
        vault: String,
    },
}

impl Principal {
    pub fn allows(&self, vault: &str) -> bool {
        match self {
            Principal::Control => true,
            Principal::Peer { vault: granted } => granted == vault,
            Principal::Agent(scope) => scope.allows(vault),
        }
    }

    /// Whether the caller may create/delete vaults and manage global settings.
    pub fn is_admin(&self) -> bool {
        match self {
            Principal::Control => true,
            Principal::Agent(scope) => scope.all_vaults(),
            Principal::Peer { .. } => false,
        }
    }
}

/// Identity (vault) authorization attached to an authenticated agent request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentScope {
    pub client_id: String,
    pub vault_ids: Vec<String>,
}

impl AgentScope {
    pub fn allows(&self, vault_id: &str) -> bool {
        self.vault_ids
            .iter()
            .any(|v| v == ALL_VAULTS || v == vault_id)
    }

    pub fn all_vaults(&self) -> bool {
        self.vault_ids.iter().any(|v| v == ALL_VAULTS)
    }
}

fn normalize_vault_ids(ctx: &Ctx, ids: Option<Vec<String>>) -> Result<Vec<String>> {
    let ids = ids.unwrap_or_else(|| vec![ALL_VAULTS.to_string()]);
    ensure!(!ids.is_empty(), bad_request("vaultIds must not be empty"));
    if ids.iter().any(|v| v == ALL_VAULTS) {
        return Ok(vec![ALL_VAULTS.to_string()]);
    }
    let mut out = Vec::new();
    for v in ids {
        validate_vault_id(&v)?;
        ensure!(
            ctx.keyring.contains(&v),
            not_found(format!("Unknown identity '{v}'"))
        );
        if !out.contains(&v) {
            out.push(v);
        }
    }
    Ok(out)
}

/// `(status, expires_at, client_id, token_enc, vault_ids_json)` of an access request.
type PollRow = (String, i64, Option<String>, Option<Vec<u8>>, String);

fn token_purpose(request_id: &str) -> String {
    format!("agent-token:{request_id}")
}

/// Withdraw outstanding approval exchanges and remove just the deleted Identity
/// from active grants. An all-Identity grant also covers future Identities.
pub(crate) fn remove_identity_access(tx: &Transaction<'_>, id: &str, now: i64) -> Result<()> {
    tx.execute(
        "UPDATE agent_clients SET revoked_at = ?2
         WHERE revoked_at IS NULL AND ?1 IN (SELECT value FROM json_each(vault_ids_json))
           AND (json_array_length(vault_ids_json) = 1 OR id IN
                (SELECT client_id FROM agent_requests WHERE status = 'approved'))",
        params![id, now],
    )?;
    tx.execute(
        "UPDATE agent_clients SET vault_ids_json =
            (SELECT json_group_array(value) FROM json_each(vault_ids_json) WHERE value <> ?1)
         WHERE revoked_at IS NULL AND ?1 IN (SELECT value FROM json_each(vault_ids_json))",
        [id],
    )?;
    tx.execute(
        "UPDATE agent_requests SET status = 'denied', token_enc = NULL, client_id = NULL
         WHERE status IN ('pending', 'approved') AND ?1 IN (SELECT value FROM json_each(vault_ids_json))",
        [id],
    )?;
    Ok(())
}

impl SyncStore {
    pub async fn create_agent_token(
        &self,
        name: String,
        vault_ids: Option<Vec<String>>,
        kind: &'static str,
    ) -> Result<CreatedToken> {
        let name = name.trim().to_string();
        ensure!(
            !name.is_empty() && name.len() <= 120,
            bad_request("name must be 1-120 chars")
        );
        self.write(move |tx, ctx, fx| {
            let c = CreatedToken {
                client_id: Uuid::new_v4().to_string(),
                name,
                token: random_token("sq_agent_"),
                created_at: now_ms(),
                vault_ids: normalize_vault_ids(ctx, vault_ids)?,
            };
            tx.execute(
                "INSERT INTO agent_clients (id, name, kind, token_hash, vault_ids_json, scope, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'full', ?6)",
                params![c.client_id, c.name, kind, secret_hash(&c.token), serde_json::to_string(&c.vault_ids)?, c.created_at],
            )?;
            fx.events.push(StoreEvent::AgentAccessChanged { review_request_id: None });
            Ok(c)
        })
        .await
    }

    pub async fn list_agent_access(&self, offset: usize, active_only: bool) -> Result<AgentAccess> {
        let offset = offset.min(2_147_483_647);
        self.read(move |db, _| {
            let now = now_ms();
            let filter = if active_only {
                "WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)"
            } else {
                "WHERE ?1 = ?1"
            };
            let total: i64 = db.query_row(&format!("SELECT COUNT(*) FROM agent_clients {filter}"), params![now], |r| r.get(0))?;
            let mut stmt = db.prepare(&format!(
                "SELECT id, name, kind, created_at, last_used_at, revoked_at, expires_at, scope, vault_ids_json
                 FROM agent_clients {filter} ORDER BY created_at DESC, id LIMIT ?2 OFFSET ?3"
            ))?;
            let clients = stmt
                .query_map(params![now, PAGE_SIZE as i64, offset as i64], |r| {
                    Ok(AgentClient {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        kind: r.get(2)?,
                        created_at: r.get(3)?,
                        last_used_at: r.get(4)?,
                        revoked_at: r.get(5)?,
                        expires_at: r.get(6)?,
                        scope: r.get(7)?,
                        vault_ids: serde_json::from_str(&r.get::<_, String>(8)?).unwrap_or_default(),
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let mut stmt = db.prepare(
                "SELECT request_id, client_name, requested_at, expires_at, redirect_uri, vault_ids_json
                 FROM agent_requests WHERE status = 'pending' AND expires_at > ?1 ORDER BY requested_at",
            )?;
            let pending = stmt
                .query_map(params![now], |r| {
                    Ok(AgentRequest {
                        request_id: r.get(0)?,
                        client_name: r.get(1)?,
                        requested_at: r.get(2)?,
                        expires_at: r.get(3)?,
                        redirect_uri: r.get(4)?,
                        vault_ids: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(),
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let total = total.max(0) as usize;
            Ok(AgentAccess {
                has_more: offset + clients.len() < total,
                clients,
                pending,
                total,
                offset,
            })
        })
        .await
    }

    pub async fn revoke_agent_client(&self, id: String) -> Result<bool> {
        self.write(move |tx, _, fx| {
            let n = tx.execute(
                "UPDATE agent_clients SET revoked_at = ?2 WHERE id = ?1 AND revoked_at IS NULL",
                params![id, now_ms()],
            )?;
            tx.execute(
                "UPDATE agent_requests SET status = 'denied', token_enc = NULL, client_id = NULL
                 WHERE client_id = ?1 AND status = 'approved'",
                [id],
            )?;
            fx.events.push(StoreEvent::AgentAccessChanged {
                review_request_id: None,
            });
            Ok(n > 0)
        })
        .await
    }

    /// Resolves an agent bearer token to its vault scope (and records its use).
    pub async fn authenticate_agent(&self, token: &str) -> Result<Option<AgentScope>> {
        if !token.starts_with("sq_agent_") {
            return Ok(None);
        }
        let hash = secret_hash(token);
        self.write(move |tx, _, _| {
            let now = now_ms();
            let row: Option<(String, String)> = tx
                .query_row(
                    "SELECT id, vault_ids_json FROM agent_clients
                     WHERE token_hash = ?1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)",
                    params![hash, now],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((client_id, vaults)) = row else {
                return Ok(None);
            };
            tx.execute("UPDATE agent_clients SET last_used_at = ?2 WHERE id = ?1", params![client_id, now])?;
            Ok(Some(AgentScope {
                client_id,
                vault_ids: serde_json::from_str(&vaults)?,
            }))
        })
        .await
    }

    /// A prior command in the same MCP batch may have waited for a browser
    /// while the operator withdrew or narrowed this grant.
    pub async fn current_agent_scope(&self, client_id: String) -> Result<AgentScope> {
        self.read(move |db, _| {
            let vaults: String = db
                .query_row(
                    "SELECT vault_ids_json FROM agent_clients WHERE id = ?1 AND revoked_at IS NULL
                 AND (expires_at IS NULL OR expires_at > ?2)",
                    params![client_id, now_ms()],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or_else(|| crate::sync::forbidden("Agent access was withdrawn"))?;
            Ok(AgentScope {
                client_id,
                vault_ids: serde_json::from_str(&vaults)?,
            })
        })
        .await
    }

    /// An agent asks for access; the user approves or denies it in the shell / CLI.
    pub async fn create_agent_request(
        &self,
        client_name: String,
        redirect_uri: Option<String>,
        vault_ids: Option<Vec<String>>,
    ) -> Result<NewAgentRequest> {
        let client_name = client_name.trim().to_string();
        ensure!(
            !client_name.is_empty()
                && client_name.len() <= 120
                && !client_name.contains(char::is_control),
            bad_request("clientName must be 1-120 printable chars")
        );
        if let Some(uri) = &redirect_uri {
            let parsed =
                url::Url::parse(uri).map_err(|_| bad_request("redirectUri must be a URL"))?;
            ensure!(
                parsed.scheme() == "https"
                    || (parsed.scheme() == "http"
                        && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))),
                bad_request("redirectUri must be https or a loopback http URL")
            );
        }
        let poll_secret = random_token("sq_poll_");
        let request = NewAgentRequest {
            request_id: Uuid::new_v4().to_string(),
            poll_secret: poll_secret.clone(),
            expires_at: now_ms() + REQUEST_TTL_MS,
        };
        let r = request.clone();
        self.write(move |tx, ctx, fx| {
            let vault_ids = normalize_vault_ids(ctx, vault_ids)?;
            let now = now_ms();
            tx.execute(
                "UPDATE agent_requests SET status = 'expired', token_enc = NULL WHERE status IN ('pending', 'approved') AND expires_at <= ?1",
                params![now],
            )?;
            let pending: i64 =
                tx.query_row("SELECT COUNT(*) FROM agent_requests WHERE status = 'pending'", [], |row| row.get(0))?;
            ensure!(pending < MAX_PENDING_REQUESTS, conflict("Too many pending agent access requests"));
            tx.execute(
                "INSERT INTO agent_requests (request_id, client_name, redirect_uri, requested_at, expires_at, status,
                     poll_secret_hash, vault_ids_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'pending', ?6, ?7)",
                params![
                    r.request_id,
                    client_name,
                    redirect_uri,
                    now,
                    r.expires_at,
                    secret_hash(&poll_secret),
                    serde_json::to_string(&vault_ids)?
                ],
            )?;
            fx.events.push(StoreEvent::AgentAccessChanged {
                review_request_id: Some(r.request_id.clone()),
            });
            Ok(())
        })
        .await?;
        Ok(request)
    }

    pub async fn approve_agent_request(&self, request_id: String) -> Result<String> {
        self.write(move |tx, ctx, fx| {
            let now = now_ms();
            let row: Option<(String, i64, String)> = tx
                .query_row(
                    "SELECT client_name, expires_at, vault_ids_json FROM agent_requests
                     WHERE request_id = ?1 AND status = 'pending'",
                    params![request_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let (name, expires_at, vaults) = row.ok_or_else(|| not_found("No pending request with that id"))?;
            ensure!(expires_at > now, conflict("Request expired"));
            normalize_vault_ids(ctx, Some(serde_json::from_str(&vaults)?))?;
            let token = random_token("sq_agent_");
            let client_id = Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO agent_clients (id, name, kind, token_hash, vault_ids_json, scope, created_at, expires_at)
                 VALUES (?1, ?2, 'interactive', ?3, ?4, 'full', ?5, ?6)",
                params![client_id, name, secret_hash(&token), vaults, now, expires_at],
            )?;
            tx.execute(
                "UPDATE agent_requests SET status = 'approved', client_id = ?2, token_enc = ?3 WHERE request_id = ?1",
                params![request_id, client_id, ctx.master.seal(&token_purpose(&request_id), token.as_bytes())],
            )?;
            fx.events.push(StoreEvent::AgentAccessChanged { review_request_id: None });
            Ok(client_id)
        })
        .await
    }

    pub async fn deny_agent_request(&self, request_id: String) -> Result<()> {
        self.write(move |tx, _, fx| {
            let n = tx.execute(
                "UPDATE agent_requests SET status = 'denied' WHERE request_id = ?1 AND status = 'pending'",
                params![request_id],
            )?;
            ensure!(n > 0, not_found("No pending request with that id"));
            fx.events.push(StoreEvent::AgentAccessChanged { review_request_id: None });
            Ok(())
        })
        .await
    }

    /// The requesting agent polls with its secret; an approved token is handed out exactly once.
    pub async fn poll_agent_request(
        &self,
        request_id: String,
        poll_secret: String,
    ) -> Result<AgentPoll> {
        let hash = secret_hash(&poll_secret);
        self.write(move |tx, ctx, fx| {
            let now = now_ms();
            let row: Option<PollRow> = tx
                .query_row(
                    "SELECT status, expires_at, client_id, token_enc, vault_ids_json FROM agent_requests
                     WHERE request_id = ?1 AND poll_secret_hash = ?2",
                    params![request_id, hash],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                )
                .optional()?;
            let (status, expires_at, client_id, token_enc, vaults) =
                row.ok_or_else(|| not_found("Unknown request or wrong poll secret"))?;
            let expired = expires_at <= now && matches!(status.as_str(), "pending" | "approved");
            if expired {
                tx.execute(
                    "UPDATE agent_requests SET status = 'expired', token_enc = NULL WHERE request_id = ?1",
                    params![request_id],
                )?;
                return Ok(AgentPoll {
                    status: "expired".into(),
                    client_id: None,
                    token: None,
                    vault_ids: None,
                });
            }
            if status == "approved"
                && let (Some(client_id), Some(sealed)) = (client_id.clone(), token_enc)
            {
                // An earlier version could revoke a client without cancelling its exchange.
                let live = tx.execute(
                    "UPDATE agent_clients SET expires_at = NULL WHERE id = ?1 AND revoked_at IS NULL
                     AND (expires_at IS NULL OR expires_at > ?2)",
                    params![client_id, now],
                )?;
                if live == 0 {
                    tx.execute(
                        "UPDATE agent_requests SET status = 'denied', token_enc = NULL, client_id = NULL WHERE request_id = ?1",
                        [request_id],
                    )?;
                    fx.events.push(StoreEvent::AgentAccessChanged { review_request_id: None });
                    return Ok(AgentPoll { status: "denied".into(), client_id: None, token: None, vault_ids: None });
                }
                let token = String::from_utf8(ctx.master.open(&token_purpose(&request_id), &sealed)?)?;
                tx.execute(
                    "UPDATE agent_requests SET status = 'exchanged', token_enc = NULL WHERE request_id = ?1",
                    params![request_id],
                )?;
                fx.events.push(StoreEvent::AgentAccessChanged { review_request_id: None });
                return Ok(AgentPoll {
                    status: "approved".into(),
                    client_id: Some(client_id),
                    token: Some(token),
                    vault_ids: Some(serde_json::from_str(&vaults)?),
                });
            }
            Ok(AgentPoll {
                status,
                client_id,
                token: None,
                vault_ids: None,
            })
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tokens_are_scoped_hashed_and_revocable() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node".into())?;
        store
            .create_vault(Some("work".into()), "Work".into(), None)
            .await?;
        let t = store
            .create_agent_token("ci".into(), Some(vec!["work".into()]), "headless")
            .await?;
        let scope = store.authenticate_agent(&t.token).await?.unwrap();
        assert!(scope.allows("work") && !scope.allows("personal"));
        assert!(store.authenticate_agent("sq_agent_nope").await?.is_none());
        assert!(
            store
                .create_agent_token("x".into(), Some(vec!["missing".into()]), "headless")
                .await
                .is_err()
        );
        let access = store.list_agent_access(0, true).await?;
        assert_eq!(access.total, 1);
        assert_eq!(access.clients[0].vault_ids, vec!["work"]);
        assert!(store.revoke_agent_client(t.client_id.clone()).await?);
        assert!(store.authenticate_agent(&t.token).await?.is_none());
        assert_eq!(store.list_agent_access(0, true).await?.total, 0);
        drop(store);
        let raw = std::fs::read(dir.path().join("sync.sqlite3"))?;
        let wal = std::fs::read(dir.path().join("sync.sqlite3-wal")).unwrap_or_default();
        assert!(!raw.windows(t.token.len()).any(|w| w == t.token.as_bytes()));
        assert!(!wal.windows(t.token.len()).any(|w| w == t.token.as_bytes()));
        Ok(())
    }

    #[tokio::test]
    async fn approval_flow_hands_out_token_once() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node".into())?;
        let req = store
            .create_agent_request("Claude".into(), None, None)
            .await?;
        assert_eq!(store.list_agent_access(0, false).await?.pending.len(), 1);
        assert_eq!(
            store
                .poll_agent_request(req.request_id.clone(), req.poll_secret.clone())
                .await?
                .status,
            "pending"
        );
        assert!(
            store
                .poll_agent_request(req.request_id.clone(), "wrong".into())
                .await
                .is_err()
        );
        let client_id = store.approve_agent_request(req.request_id.clone()).await?;
        let poll = store
            .poll_agent_request(req.request_id.clone(), req.poll_secret.clone())
            .await?;
        assert_eq!(poll.client_id.as_deref(), Some(client_id.as_str()));
        let token = poll.token.unwrap();
        assert!(
            store
                .authenticate_agent(&token)
                .await?
                .unwrap()
                .all_vaults()
        );
        let again = store
            .poll_agent_request(req.request_id.clone(), req.poll_secret)
            .await?;
        assert_eq!(again.status, "exchanged");
        assert!(again.token.is_none());
        let denied = store
            .create_agent_request("Other".into(), None, None)
            .await?;
        store.deny_agent_request(denied.request_id.clone()).await?;
        assert_eq!(
            store
                .poll_agent_request(denied.request_id, denied.poll_secret)
                .await?
                .status,
            "denied"
        );
        Ok(())
    }

    #[tokio::test]
    async fn withdrawn_approval_never_hands_out_a_token() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node".into())?;
        let request = store
            .create_agent_request("fixture".into(), None, None)
            .await?;
        let id = store
            .approve_agent_request(request.request_id.clone())
            .await?;
        assert!(store.revoke_agent_client(id).await?);
        drop(store);
        let store = SyncStore::open(dir.path(), "node".into())?;
        for _ in 0..2 {
            let poll = store
                .poll_agent_request(request.request_id.clone(), request.poll_secret.clone())
                .await?;
            assert_eq!(poll.status, "denied");
            assert!(poll.token.is_none() && poll.client_id.is_none() && poll.vault_ids.is_none());
        }
        Ok(())
    }

    #[tokio::test]
    async fn legacy_withdrawn_approval_is_scrubbed_on_first_poll() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node".into())?;
        let request = store
            .create_agent_request("fixture".into(), None, None)
            .await?;
        let id = store
            .approve_agent_request(request.request_id.clone())
            .await?;
        store
            .write(move |tx, _, _| {
                tx.execute(
                    "UPDATE agent_clients SET revoked_at = 1 WHERE id = ?1",
                    [id],
                )?;
                Ok(())
            })
            .await?;
        let poll = store
            .poll_agent_request(request.request_id, request.poll_secret)
            .await?;
        assert_eq!(poll.status, "denied");
        assert!(poll.client_id.is_none() && poll.token.is_none());
        store.read(|db, _| {
            let withdrawn: bool = db.query_row(
                "SELECT status = 'denied' AND token_enc IS NULL AND client_id IS NULL FROM agent_requests",
                [], |row| row.get(0),
            )?;
            assert!(withdrawn);
            Ok(())
        }).await
    }

    #[tokio::test]
    async fn replacing_an_identity_requires_fresh_grants() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node".into())?;
        store
            .create_vault(Some("work".into()), "Work".into(), None)
            .await?;
        let only = Some(vec!["work".to_string()]);
        let both = Some(vec!["work".to_string(), "personal".to_string()]);
        let single = store
            .create_agent_token("one".into(), only.clone(), "headless")
            .await?;
        let all = store
            .create_agent_token("all".into(), None, "headless")
            .await?;
        let pending = store
            .create_agent_request("pending".into(), None, only)
            .await?;
        let approved = store
            .create_agent_request("approved".into(), None, both.clone())
            .await?;
        let unclaimed = store
            .approve_agent_request(approved.request_id.clone())
            .await?;
        let active = store
            .create_agent_request("active".into(), None, both)
            .await?;
        store
            .approve_agent_request(active.request_id.clone())
            .await?;
        let token = store
            .poll_agent_request(active.request_id, active.poll_secret)
            .await?
            .token
            .unwrap();
        let unaffected = store
            .create_agent_request("personal".into(), None, Some(vec!["personal".into()]))
            .await?;
        let (_, invite) = store
            .create_pair_ticket(vec!["work".into(), "personal".into()], 60000)
            .await?;
        let (_, unrelated) = store
            .create_pair_ticket(vec!["personal".into()], 60000)
            .await?;
        let device = || crate::sync::PairingPeer {
            node_id: "device".into(),
            name: "Device".into(),
            addr_json: String::new(),
            role: "headless".into(),
        };
        let (_, approved_ticket) = store
            .create_pair_ticket(vec!["work".into()], 60_000)
            .await?;
        assert!(
            store
                .accept_pairing(device(), approved_ticket)
                .await?
                .is_some()
        );
        store.delete_vault("work".into()).await?;
        drop(store);
        let store = SyncStore::open(dir.path(), "node".into())?;
        store
            .create_vault(Some("work".into()), "Replacement".into(), None)
            .await?;
        assert!(store.authenticate_agent(&single.token).await?.is_none());
        let narrowed = store.authenticate_agent(&token).await?.unwrap();
        assert_eq!(narrowed.vault_ids, ["personal"]);
        assert!(
            store
                .authenticate_agent(&all.token)
                .await?
                .unwrap()
                .all_vaults()
        );
        assert!(
            !store
                .list_agent_access(0, true)
                .await?
                .clients
                .iter()
                .any(|c| c.id == unclaimed)
        );
        for request in [pending, approved] {
            assert!(
                store
                    .approve_agent_request(request.request_id.clone())
                    .await
                    .is_err()
            );
            let poll = store
                .poll_agent_request(request.request_id, request.poll_secret)
                .await?;
            assert_eq!(poll.status, "denied");
            assert!(poll.token.is_none() && poll.client_id.is_none());
        }
        assert_eq!(
            store
                .poll_agent_request(unaffected.request_id, unaffected.poll_secret)
                .await?
                .status,
            "pending"
        );
        assert!(store.accept_pairing(device(), invite).await?.is_none());
        assert!(
            store
                .set_peer_vault("device".into(), "work".into(), true)
                .await
                .is_err()
        );
        assert!(store.accept_pairing(device(), unrelated).await?.is_some());
        Ok(())
    }

    #[tokio::test]
    async fn a_legacy_deleted_identity_cannot_revive_an_old_grant() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = SyncStore::open(dir.path(), "node".into())?;
        store
            .create_vault(Some("work".into()), "Work".into(), None)
            .await?;
        let old = store
            .create_agent_token("old".into(), Some(vec!["work".into()]), "headless")
            .await?;
        // Simulate the tombstone and surviving grant left by a previous release.
        store
            .write(|tx, ctx, _| {
                tx.execute(
                    "UPDATE vaults SET deleted_at = ?1 WHERE vault_id = 'work'",
                    [now_ms()],
                )?;
                ctx.keyring.remove("work");
                Ok(())
            })
            .await?;
        store
            .create_vault(Some("work".into()), "New Work".into(), None)
            .await?;
        assert!(store.authenticate_agent(&old.token).await?.is_none());
        Ok(())
    }
}
