#!/usr/bin/env python3
"""connect.py — super-lite MCP client for an agent-integrations relay session.

Connects to a session-based MCP relay (the protocol shipped by
@particle-academy/agent-integrations): POST JSON-RPC to /inbox, read the host's
responses from a server-sent-events /events stream. Drives any app that mounts
the relay + a MicroMcpServer (e.g. the Fancy UI Agent Playground).

Deps: Python 3.8+ stdlib only.

Usage:
  python3 connect.py <url> tools                  # list the host's tools
  python3 connect.py <url> call <name> ['<json>']  # call a tool (args default {})
  python3 connect.py <url> send '<jsonrpc>'        # send a raw JSON-RPC frame
  python3 connect.py <url> watch                   # stream every frame from host

<url> is whatever connection URL you were handed; the token (the "inline key")
may be in it (#token=…, ?token=… or ?key=…) or supplied via MCP_TOKEN. Forms:
  https://host/agent-playground#session=ABC&token=XYZ
  https://host/agent-playground?session=ABC&token=XYZ
  https://host/agent-relay/ABC?token=XYZ
  https://host/agent-relay/ABC/inbox?token=XYZ

Env: MCP_TOKEN, MCP_RELAY_PATH (default agent-relay), MCP_INSECURE (skip TLS).
MCP_ALLOW_QUERY_FALLBACK=1 explicitly enables old-relay compatibility (default off).
MCP_CLIENT_LABEL is a manual routing label or auto; it defaults to no label.

Sending: HTTP 503 {"error":"relay_busy"} permits resending an unaccepted frame.
HTTP 400 with the exact client_label_required code permits one labelled retry,
after reconnecting. Other failures are reported without a resend.
  MCP_SEND_ATTEMPTS=5        tries per frame, the first included
  MCP_RETRY_BASE_MS=500      first wait, doubling; a longer Retry-After wins
  MCP_RETRY_MAX_MS=10000     longest wait; a Retry-After above it ends the tries
  MCP_SEND_TIMEOUT_MS=30000  how long the relay may stay silent on one POST
  MCP_OPEN_TIMEOUT_MS=10000  how long to wait for the receive stream to open
"""
import email.utils
import http.client
import io
import json
import os
import re
import secrets
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

RELAY_PATH = os.environ.get("MCP_RELAY_PATH", "agent-relay")


def insecure_from_env(value):
    value = (value or "").strip(" \t\r\n\v\f").lower()
    if value in ("1", "true", "yes", "on"):
        return True
    if value not in ("", "0", "false", "no", "off"):
        sys.stderr.write("MCP_INSECURE accepts 1, true, yes, or on to skip TLS verification; unknown value ignored.\n")
    return False


INSECURE = insecure_from_env(os.environ.get("MCP_INSECURE"))
SSL_CTX = ssl._create_unverified_context() if INSECURE else None


def die(msg):
    sys.stderr.write("error: " + msg + "\n")
    sys.exit(1)


def initial_label():
    value = os.environ.get("MCP_CLIENT_LABEL") or ""
    if value and not value.strip():
        die("client label must not be blank")
    return "client-" + secrets.token_hex(16) if value == "auto" else value


CLIENT_LABEL = initial_label()


def label_address(address, label):
    if not label:
        return address
    parts = urllib.parse.urlsplit(address)
    query = [(key, value) for key, value in urllib.parse.parse_qsl(parts.query, keep_blank_values=True) if key != "client"]
    query.append(("client", label))
    return urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(query)))


def reason_of(error, token):
    """Keep the transport cause, without urllib's enclosing request address."""
    detail = re.sub(r"https?://[^\s<>\"']+", "[request address]",
                    str(getattr(error, "reason", error)), flags=re.IGNORECASE)
    return detail.replace(token, "[credential]") if token else detail


def setting(name, default, smallest):
    raw = os.environ.get(name) or str(default)
    if not re.fullmatch("[0-9]{1,9}", raw) or int(raw) < smallest:
        die("%s must be a whole number from %d to 999999999, not '%s'" % (name, smallest, raw))
    return int(raw)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Following a redirect would send the frame a second time."""

    def redirect_request(self, *args, **kwargs):
        return None


def retry_after_ms(value):
    """The wait a Retry-After header asks for; 0 when there is none we can read."""
    value = (value or "").strip()
    if re.fullmatch("[0-9]+", value):
        return int(value) * 1000
    try:
        at = email.utils.parsedate_to_datetime(value).timestamp()
    except (TypeError, ValueError, IndexError, OverflowError):
        return 0
    return max(0, int((at - time.time()) * 1000))


def is_busy(body):
    try:
        parsed = json.loads(body.decode("utf-8"))
    except ValueError:
        return False
    return isinstance(parsed, dict) and parsed.get("error") == "relay_busy"


def is_timeout(err):
    return isinstance(err, socket.timeout) or isinstance(getattr(err, "reason", None), socket.timeout)


def hint(status):
    if status == 401:
        return "the relay rejected the token; the session link may have expired, or the relay may be too old. Legacy relays need MCP_ALLOW_QUERY_FALLBACK=1; it cannot override a Bearer challenge or prior header acceptance"
    if status == 403:
        return "the relay rejected the token; the session link may have expired"
    if status == 404:
        return "the relay answered not found; check the relay path and session id"
    return ""


UNKNOWN = "Whether it was accepted is unknown, so it was not sent again."


def endpoints(url):
    """Parse a connection URL into (inbox, events) relay endpoints."""
    u = urllib.parse.urlparse(url)
    # The fragment first: share links put the session and token there because a
    # fragment is never sent to a server. Each value falls back to the query.
    f = urllib.parse.parse_qs(u.fragment)
    q = urllib.parse.parse_qs(u.query)
    token = os.environ.get("MCP_TOKEN") or (f.get("token") or f.get("key") or q.get("token") or q.get("key") or [""])[0]
    session = (f.get("session") or q.get("session") or [""])[0]
    origin = "%s://%s" % (u.scheme, u.netloc)
    if session:
        base = "%s/%s" % (origin, RELAY_PATH.strip("/"))
    else:
        segs = [s for s in u.path.split("/") if s]
        if segs and segs[-1] in ("inbox", "events", "outbox"):
            segs = segs[:-1]
        session = segs[-1] if segs else ""
        base = origin + "".join("/" + s for s in segs[:-1])
    if not token:
        die("no token in URL and MCP_TOKEN unset")
    if not session:
        die("could not determine session from URL")
    if not re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", token):
        die("invalid relay token for a Bearer header")
    inbox = "%s/%s/inbox" % (base, session)
    events = "%s/%s/events?direction=outbound" % (base, session)
    # The CDN-safe receive leg. Cloudflare's HTTP/3 edge resets SSE, so a client
    # that only knows about `events` silently receives nothing from behind it.
    poll = "%s/%s/poll?direction=outbound" % (base, session)
    return session, label_address(inbox, CLIENT_LABEL), label_address(events, CLIENT_LABEL), label_address(poll, CLIENT_LABEL), {"authorization": "Bearer " + token}


class Relay:
    def __init__(self, inbox, events, headers):
        self.inbox = inbox
        self.events = events
        self.headers = headers
        self.auth_lock = threading.Lock()
        self.client_label = CLIENT_LABEL
        self.receive_generation = 0
        self.stream = None
        self.header_only = False
        self.legacy_query = False
        self.legacy_warned = False
        self.allow_query_fallback = os.environ.get("MCP_ALLOW_QUERY_FALLBACK") == "1"
        self.lock = threading.Lock()
        self.responses = {}
        self.watch = False
        self.opened = threading.Event()
        self.open_error = None
        self.attempts = setting("MCP_SEND_ATTEMPTS", 5, 1)
        self.retry_base_ms = setting("MCP_RETRY_BASE_MS", 500, 0)
        self.retry_max_ms = setting("MCP_RETRY_MAX_MS", 10000, 0)
        self.send_timeout_ms = setting("MCP_SEND_TIMEOUT_MS", 30000, 1)
        self.open_timeout_ms = setting("MCP_OPEN_TIMEOUT_MS", 10000, 0)
        self.sender = urllib.request.build_opener(
            _NoRedirect, urllib.request.HTTPSHandler(context=SSL_CTX))

    def _open(self, request, timeout=None):
        """One run's shared receive/send decision; only an unchallenged 401 retries."""
        deadline = time.monotonic() + timeout if timeout is not None else None
        token = self.headers.get("authorization", "").partition(" ")[2]
        label_retried = False
        for attempt in range(3):
            with self.auth_lock:
                header = not self.legacy_query or self.header_only
                label = self.client_label
            address = label_address(request.full_url, label)
            headers = {name: value for name, value in request.header_items() if name.lower() != "authorization"}
            if header:
                headers["Authorization"] = self.headers["authorization"]
            else:
                address += ("&" if "?" in address else "?") + "token=" + urllib.parse.quote(token, safe="")
            current = urllib.request.Request(address, data=request.data, headers=headers, method=request.get_method())
            remaining = deadline - time.monotonic() if deadline is not None else None
            if remaining is not None and remaining <= 0:
                raise TimeoutError("relay request deadline expired")
            try:
                response = self.sender.open(current, **({"timeout": remaining} if remaining is not None else {}))
            except urllib.error.HTTPError as error:
                response = error
            status = response.code
            if status == 400 and not label and not label_retried:
                try:
                    body = response.read(16385)
                except (OSError, http.client.HTTPException):
                    body = b""
                # Keep an unrelated refusal readable for the existing caller.
                replacement = urllib.error.HTTPError(request.full_url, status, response.reason, response.headers, io.BytesIO(body))
                response.close()
                response = replacement
                try:
                    decoded = json.loads(body) if len(body) <= 16384 else None
                except (ValueError, UnicodeError):
                    decoded = None
                if isinstance(decoded, dict) and decoded.get("error") == "client_label_required":
                    with self.auth_lock:
                        if not self.client_label:
                            self.client_label = "client-" + secrets.token_hex(16)
                    label_retried = True
                    if request.get_method() == "POST":
                        try:
                            self._reconnect()
                        except OSError:
                            raise response
                    response.close()
                    continue
            challenges = ",".join(response.headers.get_all("WWW-Authenticate", []))
            bearer = status == 401 and re.search(r"(?:^|,)\s*Bearer(?:\s|,|$)", challenges, flags=re.IGNORECASE)
            with self.auth_lock:
                if header and 200 <= status < 300 or bearer:
                    self.header_only = True
                retry = attempt == 0 and header and status == 401 and self.allow_query_fallback and not self.header_only
            if retry:
                response.close()
                with self.auth_lock:
                    if self.header_only:
                        raise response
                    self.legacy_query = True
                    if not self.legacy_warned:
                        self.legacy_warned = True
                        sys.stderr.write("warning: the session token is now sent in the request address, where servers and proxies may log it.\n")
                continue
            if isinstance(response, urllib.error.HTTPError):
                raise response
            return response
        raise RuntimeError("relay authentication did not settle")

    def _read_sse(self, generation):
        req = urllib.request.Request(self.events, headers=dict(self.headers, accept="text/event-stream"))
        with self._open(req) as resp:
            with self.lock:
                if generation != self.receive_generation:
                    return
                self.stream = resp
            self.opened.set()
            for raw in resp:
                if generation != self.receive_generation:
                    return
                line = raw.decode("utf-8", "ignore").rstrip("\r\n")
                if not line.startswith("data: "):
                    continue
                try:
                    frame = json.loads(line[6:])
                except ValueError:
                    continue
                if self.watch:
                    print(json.dumps(frame))
                    sys.stdout.flush()
                elif "id" in frame:
                    with self.lock:
                        self.responses[frame["id"]] = frame

    def _receive(self, generation):
        error = None
        try:
            self._read_sse(generation)
        except urllib.error.HTTPError as err:
            why = hint(err.code)
            error = "the relay refused the event stream (HTTP %d)%s" % (err.code, ": " + why if why else "")
        except (OSError, http.client.HTTPException) as err:
            reason = reason_of(err, self.headers.get("authorization", "").partition(" ")[2])
            if self.opened.is_set() and generation == self.receive_generation:
                sys.stderr.write("warning: the event stream broke (%s)\n" % reason)
            error = "could not open the event stream (%s)" % reason
        with self.lock:
            if generation == self.receive_generation:
                self.open_error = error
                self.opened.set()

    def _reconnect(self):
        with self.lock:
            self.receive_generation += 1
            generation = self.receive_generation
            stream = self.stream
            self.open_error = None
            self.opened.clear()
        # Wake an old urllib reader without closing its buffered file from a
        # different thread. Its own context manager closes it after shutdown.
        connection = getattr(getattr(getattr(stream, "fp", None), "raw", None), "_sock", None)
        if connection is not None:
            try:
                connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        threading.Thread(target=self._receive, args=(generation,), daemon=True).start()
        if not self.opened.wait(max(1.0, self.open_timeout_ms / 1000.0)) or self.open_error:
            raise OSError("could not reopen the receive stream")

    def start(self):
        """Open the receive stream, and return only once it is open: a relay that
        does not hold frames for a late subscriber would drop the reply."""
        began = time.time()
        threading.Thread(target=self._receive, args=(self.receive_generation,), daemon=True).start()
        time.sleep(1.0)  # let the subscription register (pings host: peer_joined)
        if not self.opened.wait(max(0.0, self.open_timeout_ms / 1000.0 - (time.time() - began))):
            sys.stderr.write("warning: the event stream has not opened after %d ms; sending anyway, "
                             "but the reply may be missed.\n" % ((time.time() - began) * 1000))
        elif self.open_error:
            die(self.open_error + ". Nothing was sent.")

    def _fail(self, frame, reason, attempts, outcome, message, status=None, detail=""):
        """A frame that did not get through, said twice: on stderr for a person,
        and on stdout as the JSON-RPC error of a request that has an id."""
        frame = frame if isinstance(frame, dict) else {}
        if frame.get("id") is not None and isinstance(frame.get("method"), str):
            data = {"reason": reason, "method": frame["method"]}
            if status is not None:
                data["status"] = status
            data.update(attempts=attempts, outcome=outcome)
            print(json.dumps({"jsonrpc": "2.0", "id": frame["id"],
                              "error": {"code": -32000, "message": message, "data": data}}, indent=2))
            sys.stdout.flush()
        die(message + (" (%s)" % detail if detail else ""))

    def post(self, frame):
        """Send one frame, or report why not and exit. Returns once the relay has
        accepted it, so the frames of one run always go out in order."""
        data = json.dumps(frame).encode("utf-8")
        method = str(frame.get("method") or "the frame") if isinstance(frame, dict) else "the frame"
        attempt = 1
        while True:
            req = urllib.request.Request(
                self.inbox, data=data, method="POST",
                headers=dict(self.headers, **{"content-type": "application/json"}),
            )
            body = b""
            try:
                self._open(req, timeout=self.send_timeout_ms / 1000.0).close()
                return
            except urllib.error.HTTPError as err:
                status, headers = err.code, err.headers
                try:
                    body = err.read(65536)
                except (OSError, http.client.HTTPException):
                    pass  # no whole body, so it cannot count as relay_busy
                finally:
                    err.close()
            except (OSError, http.client.HTTPException) as err:
                if is_timeout(err):
                    self._fail(frame, "timeout", attempt, "unknown",
                               "no answer to %s within %d ms. %s" % (method, self.send_timeout_ms, UNKNOWN))
                self._fail(frame, "network", attempt, "unknown",
                           "the connection failed while sending %s. %s" % (method, UNKNOWN),
                           detail=reason_of(err, self.headers.get("authorization", "").partition(" ")[2]))

            if status != 503 or not is_busy(body):
                if 400 <= status < 500 and status != 408:
                    self._fail(frame, "rejected", attempt, "not_accepted",
                               "the relay refused %s with HTTP %d. It was not accepted." % (method, status),
                               status, hint(status))
                self._fail(frame, "rejected", attempt, "unknown",
                           "the relay answered %s with HTTP %d. %s" % (method, status, UNKNOWN), status)

            detail = ""
            if attempt < self.attempts:
                asked = retry_after_ms(headers.get("retry-after"))
                if asked <= self.retry_max_ms:
                    backoff = min(self.retry_base_ms * 2 ** min(attempt - 1, 30), self.retry_max_ms)
                    wait = max(backoff, asked)
                    attempt += 1
                    sys.stderr.write("note: the relay is busy; sending %s again in %d ms (attempt %d of %d).\n"
                                     % (method, wait, attempt, self.attempts))
                    time.sleep(wait / 1000.0)
                    continue
                detail = "it asked for a wait of %d ms, above MCP_RETRY_MAX_MS" % asked
            self._fail(frame, "relay_busy", attempt, "not_accepted",
                       "the relay is busy and did not accept %s (attempts: %d). It is safe to send it again."
                       % (method, attempt), status, detail)

    def await_id(self, frame_id, timeout=15.0):
        end = time.time() + timeout
        while time.time() < end:
            with self.lock:
                if frame_id in self.responses:
                    return self.responses[frame_id]
            time.sleep(0.1)
        return None


def print_endpoints(url):
    """Conformance hook — resolve and print, so this client can be asserted
    against conformance/endpoints.json in CI like every other implementation of
    this contract. Without it the Python client is never imported by any test
    and drifts freely, which is what happened."""
    session, inbox, events, poll, headers = endpoints(url)
    print(json.dumps({"session": session, "inbox": inbox, "events": events, "poll": poll, "headers": headers}))


def main():
    args = sys.argv[1:]
    if len(args) == 2 and args[1] == "--print-endpoints":
        print_endpoints(args[0])
        return
    if len(args) < 2:
        sys.stderr.write(__doc__)
        sys.exit(2)
    url, cmd, rest = args[0], args[1], args[2:]
    _session, inbox, events, _poll, headers = endpoints(url)
    relay = Relay(inbox, events, headers)

    if cmd == "watch":
        relay.watch = True
        sys.stderr.write("# watching (Ctrl-C to stop)\n")
        relay._read_sse()
        return

    relay.start()
    relay.post({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": {"protocolVersion": "2025-11-25", "capabilities": {},
                           "clientInfo": {"name": "connect.py", "version": "1"}}})
    if relay.await_id(1) is None:
        die("no response — is the session live and the host connected?")
    relay.post({"jsonrpc": "2.0", "method": "notifications/initialized"})

    if cmd == "tools":
        relay.post({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        result = relay.await_id(2)
    elif cmd == "call":
        if not rest:
            die("usage: connect.py <url> call <name> ['<json-args>']")
        name = rest[0]
        arguments = json.loads(rest[1]) if len(rest) > 1 else {}
        relay.post({"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                    "params": {"name": name, "arguments": arguments}})
        result = relay.await_id(3)
    elif cmd == "send":
        if not rest:
            die("usage: connect.py <url> send '<jsonrpc-frame>'")
        frame = json.loads(rest[0])
        relay.post(frame)
        result = relay.await_id(frame["id"]) if "id" in frame else None
    else:
        die("unknown command (use tools|call|send|watch)")

    print(json.dumps(result, indent=2) if result is not None else "(no response)")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except urllib.error.HTTPError as error:
        die("relay refused the request (HTTP %d)" % error.code)
    except (OSError, ValueError, http.client.HTTPException):
        die("relay request or arguments refused")
