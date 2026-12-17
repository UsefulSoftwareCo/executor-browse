FROM python:3.13-slim-trixie@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
COPY knot-server /usr/local/bin/knot-server
COPY knot.toml restore.py /opt/
ENV KNOT_SCAN_PATH=/tmp/state/repos KNOT_SEALED_KEY_FILE=/tmp/state/sealed-keys \
    KNOT_SSH_HOST_KEY_FILE=/tmp/state/ssh_host_key KNOT_LFS_STORE_PATH=/tmp/state/lfs \
    KNOT_LISTEN_ADDR=0.0.0.0:17555
USER 1000:1000
ENTRYPOINT ["python", "-I", "/opt/restore.py"]
