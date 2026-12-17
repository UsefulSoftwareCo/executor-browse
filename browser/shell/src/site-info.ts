import { Array, Order, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import type { Html } from "effect/ui/html";
import { PermissionSetting, type SiteInfo, type TabSnapshot } from "@squishy/shell/protocol";
import { PanelMsg as Msg, type PanelMessage } from "./panel-message.ts";
import { icon } from "./view.ts";

type Permission = SiteInfo["permissions"][number];

const labels = {
  camera: "Camera",
  microphone: "Microphone",
  geolocation: "Location",
  notifications: "Notifications",
  popups: "Pop-ups",
  clipboard: "Clipboard",
  sound: "Sound",
};

const settings = { allow: "Allow", ask: "Ask", block: "Block", default: "Default" };

const valid = Schema.is(PermissionSetting);

const allowed = (p: Permission, setting: string) =>
  setting !== "ask" || (p.type !== "popups" && p.type !== "sound");

export function siteInfo(
  h: Html.H<PanelMessage>,
  result: AsyncResult.AsyncResult<SiteInfo, string>,
  tab: TabSnapshot,
  confirm: boolean,
) {
  return AsyncResult.match(result, {
    onInitial: () => h.small("Loading site information…"),
    onFailure: () => h.small("Could not load site information"),
    onSuccess: ({ value: info }) => {
      const { origin, securityState, certSubject, certIssuer } = info;
      const target = { tabId: tab.id, origin };
      const internal = !/^https?:/i.test(info.url);
      const secure = securityState === "secure";

      const active = (p: Permission) =>
        (p.type === "camera" && tab.capturingCamera === true) ||
        (p.type === "microphone" && tab.capturingMicrophone === true) ||
        (p.type === "popups" && (tab.blockedPopups ?? 0) > 0);

      const priority = Order.mapInput(Order.Number, (p: Permission) => (active(p) ? 0 : p.isSet ? 1 : 2));

      return [
        h.h3(internal ? info.url : origin),
        h.div
          .class("site-security")
          .children(
            icon(h, secure ? "lock" : "info"),
            internal ? "Internal page" : secure ? "Connection is secure" : "Not secure",
          ),
        certSubject !== undefined && h.small("Issued to " + certSubject),
        certIssuer !== undefined && h.small("Issued by " + certIssuer),
        tab.capturingScreen === true && h.small("Sharing your screen"),
        !internal &&
          h.div.children(
            h.hr,
            Array.map(Array.sort(info.permissions, priority), (p) =>
              h.label
                .key(p.type)
                .class("site-permission", (p.isSet || active(p)) && "is-set")
                .children(
                  h.span(
                    labels[p.type],
                    p.managed === true && h.small("Managed"),
                    active(p) && h.small(p.type === "popups" ? tab.blockedPopups + " blocked" : "In use"),
                  ),
                  h.select
                    .attr("aria-label", labels[p.type])
                    .disabled(p.managed === true)
                    .on("change", ({ value }) =>
                      p.managed !== true && valid(value) && allowed(p, value)
                        ? Msg.SetPermission({ ...target, type: p.type, setting: value })
                        : undefined,
                    )
                    .children(
                      Array.map(
                        Array.filter(PermissionSetting.literals, (value) => allowed(p, value)),
                        (setting) =>
                          h.option
                            .key(setting)
                            .attr("value", setting)
                            .selected(p.setting === setting)
                            .children(settings[setting]),
                      ),
                    ),
                ),
            ),
            h.hr,
            confirm
              ? h.div
                  .class("clear-confirm")
                  .children(
                    h.span("Clear cookies and site data? You may be signed out."),
                    h.button.on("click", Msg.ConfirmClear({ confirm: false })).children("Cancel"),
                    h.button.class("danger").on("click", Msg.ClearData(target)).children("Clear data"),
                  )
              : h.button
                  .class("panel-link")
                  .on("click", Msg.ConfirmClear({ confirm: true }))
                  .children("Clear cookies & site data"),
            h.button
              .class("panel-link")
              .on("click", Msg.Settings(target))
              .children("Site settings", icon(h, "external")),
          ),
      ];
    },
  });
}
