"""A WebSocket client for the sq tests, from the standard library only."""
import base64
import json
import os
import socket


class ClientSocket:
    """Minimal stdlib RFC 6455 client (text frames only)."""

    def __init__(self, port, token="", path="/v1/client/ws"):
        self.sock = socket.create_connection(("127.0.0.1", int(port)), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
                           f"Authorization: Bearer {token}\r\nUpgrade: websocket\r\n"
                           f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                           "Sec-WebSocket-Version: 13\r\n\r\n").encode())
        self.buf = b""
        while b"\r\n\r\n" not in self.buf:
            chunk = self.sock.recv(4096)
            assert chunk, "connection closed during the WebSocket handshake"
            self.buf += chunk
        head, self.buf = self.buf.split(b"\r\n\r\n", 1)
        assert head.startswith(b"HTTP/1.1 101"), head

    def send(self, msg):
        data = json.dumps(msg).encode()
        n = len(data)
        if n < 126:
            size = bytes([0x80 | n])
        elif n < 1 << 16:
            size = bytes([0x80 | 126]) + n.to_bytes(2, "big")
        else:
            size = bytes([0x80 | 127]) + n.to_bytes(8, "big")
        mask = os.urandom(4)
        self.sock.sendall(b"\x81" + size + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            assert chunk, "WebSocket closed"
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def receive(self):
        """The next text message."""
        message = b""
        while True:
            b0, b1 = self.read(2)
            n = b1 & 0x7F
            if n >= 126:
                n = int.from_bytes(self.read(2 if n == 126 else 8), "big")
            payload, opcode = self.read(n), b0 & 0x0F
            assert opcode != 8, "WebSocket closed"
            if opcode in (0, 1):
                message += payload
                if b0 & 0x80:
                    return json.loads(message)

    def until(self, tag):
        while True:
            msg = self.receive()
            assert msg.get("tag") != "Error", msg
            if msg.get("tag") == tag:
                return msg

    def close(self):
        self.sock.close()
