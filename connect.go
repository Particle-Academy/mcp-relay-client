// connect.go — super-lite MCP client for an agent-integrations relay session.
//
// Connects to a session-based MCP relay (the protocol shipped by
// @particle-academy/agent-integrations): POST JSON-RPC to /inbox, read the
// host's responses from a server-sent-events /events stream. Drives any app
// that mounts the relay + a MicroMcpServer (e.g. the Fancy UI Agent Playground).
//
// Stdlib only. Run with `go run connect.go ...` or `go build -o connect connect.go`.
//
// Usage:
//
//	connect <url> tools                  # list the host's tools
//	connect <url> call <name> ['<json>']  # call a tool (args default {})
//	connect <url> send '<jsonrpc>'        # send a raw JSON-RPC frame
//	connect <url> watch                   # stream every frame from the host
//
// <url> is whatever connection URL you were handed; the token (the "inline
// key") may be in it (#token=…, ?token=… or ?key=…) or supplied via MCP_TOKEN.
//
// Env: MCP_TOKEN, MCP_RELAY_PATH (default agent-relay), MCP_INSECURE (skip TLS).
// MCP_ALLOW_QUERY_FALLBACK=1 explicitly enables old-relay compatibility (default off).
// MCP_CLIENT_LABEL is a manual routing label or auto; it defaults to no label.
//
// Sending: HTTP 503 {"error":"relay_busy"} permits resending an unaccepted frame.
// HTTP 400 with the exact client_label_required code permits one labelled retry,
// after reconnecting. Other failures are reported without a resend.
//
//	MCP_SEND_ATTEMPTS=5        tries per frame, the first included
//	MCP_RETRY_BASE_MS=500      first wait, doubling; a longer Retry-After wins
//	MCP_RETRY_MAX_MS=10000     longest wait; a Retry-After above it ends the tries
//	MCP_SEND_TIMEOUT_MS=30000  how long one POST may take
//	MCP_OPEN_TIMEOUT_MS=10000  how long to wait for the receive stream to open
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

func die(msg string) {
	fmt.Fprintln(os.Stderr, "error: "+msg)
	os.Exit(1)
}

func randomLabel() string {
	var bytes [16]byte
	if _, err := rand.Read(bytes[:]); err != nil {
		die("could not create a client label")
	}
	return fmt.Sprintf("client-%x", bytes)
}

func initialLabel() string {
	value := os.Getenv("MCP_CLIENT_LABEL")
	if value != "" && strings.TrimSpace(value) == "" {
		die("client label must not be blank")
	}
	if value == "auto" {
		return randomLabel()
	}
	return value
}

var processLabel = initialLabel()

func labelAddress(address, label string) string {
	if label == "" {
		return address
	}
	separator := "?"
	if strings.Contains(address, "?") {
		separator = "&"
	}
	return address + separator + "client=" + url.QueryEscape(label)
}

func relayPath() string {
	if p := os.Getenv("MCP_RELAY_PATH"); p != "" {
		return p
	}
	return "agent-relay"
}

// setting reads a whole number from an env var, or dies naming it.
func setting(name string, fallback, smallest int) int {
	raw := os.Getenv(name)
	if raw == "" {
		return fallback
	}
	n, err := strconv.ParseUint(raw, 10, 31)
	if err != nil || len(raw) > 9 || int(n) < smallest {
		die(fmt.Sprintf("%s must be a whole number from %d to 999999999, not '%s'", name, smallest, raw))
	}
	return int(n)
}

// retryAfterMs is the wait a Retry-After header asks for; 0 when there is none
// we can read.
func retryAfterMs(value string) int {
	value = strings.TrimSpace(value)
	if value != "" && strings.Trim(value, "0123456789") == "" {
		n, err := strconv.Atoi(value)
		if err != nil || n > 999999999 {
			n = 999999999
		}
		return n * 1000
	}
	at, err := http.ParseTime(value)
	if err != nil {
		return 0
	}
	return int(max(0, time.Until(at).Milliseconds()))
}

func hint(status int) string {
	switch status {
	case 401:
		return "the relay rejected the token; the session link may have expired, or the relay may be too old. Legacy relays need MCP_ALLOW_QUERY_FALLBACK=1; it cannot override a Bearer challenge or prior header acceptance"
	case 403:
		return "the relay rejected the token; the session link may have expired"
	case 404:
		return "the relay answered not found; check the relay path and session id"
	}
	return ""
}

// url.Error includes the request address; its inner error carries the useful cause.
func reasonOf(err error, token string) string {
	for {
		var request *url.Error
		if !errors.As(err, &request) || request.Err == nil {
			break
		}
		err = request.Err
	}
	detail := regexp.MustCompile(`(?i)https?://[^\s<>"']+`).ReplaceAllString(err.Error(), "[request address]")
	if token != "" {
		detail = strings.ReplaceAll(detail, token, "[credential]")
	}
	return detail
}

const unknown = "Whether it was accepted is unknown, so it was not sent again."

func endpoints(raw string) (session, inbox, events, poll, authorization string) {
	u, err := url.Parse(raw)
	if err != nil {
		// reasonOf, not err.Error(): the latter repeats the whole URL, token included.
		die("invalid relay address")
	}
	// The fragment first: share links put the session and token there because a
	// fragment is never sent to a server. Each value falls back to the query.
	f, _ := url.ParseQuery(u.EscapedFragment())
	q := u.Query()
	pick := func(values ...string) string {
		for _, v := range values {
			if v != "" {
				return v
			}
		}
		return ""
	}
	token := pick(os.Getenv("MCP_TOKEN"), f.Get("token"), f.Get("key"), q.Get("token"), q.Get("key"))
	origin := u.Scheme + "://" + u.Host
	var base string
	if s := pick(f.Get("session"), q.Get("session")); s != "" {
		session = s
		base = origin + "/" + strings.Trim(relayPath(), "/")
	} else {
		var segs []string
		for _, s := range strings.Split(u.Path, "/") {
			if s != "" {
				segs = append(segs, s)
			}
		}
		if n := len(segs); n > 0 && (segs[n-1] == "inbox" || segs[n-1] == "events" || segs[n-1] == "outbox") {
			segs = segs[:n-1]
		}
		if len(segs) > 0 {
			session = segs[len(segs)-1]
			base = origin
			for _, s := range segs[:len(segs)-1] {
				base += "/" + s
			}
		}
	}
	if token == "" {
		die("no token in URL and MCP_TOKEN unset")
	}
	if session == "" {
		die("could not determine session from URL")
	}
	// URL parsing decoded the credential. Keep it separate from every endpoint.
	if !regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`).MatchString(token) {
		die("invalid relay token for a Bearer header")
	}
	authorization = "Bearer " + token
	inbox = fmt.Sprintf("%s/%s/inbox", base, session)
	events = fmt.Sprintf("%s/%s/events?direction=outbound", base, session)
	// The CDN-safe receive leg. Cloudflare's HTTP/3 edge resets SSE, so a client
	// that only knows about events silently receives nothing from behind it.
	poll = fmt.Sprintf("%s/%s/poll?direction=outbound", base, session)
	inbox, events, poll = labelAddress(inbox, processLabel), labelAddress(events, processLabel), labelAddress(poll, processLabel)
	return
}

type frame map[string]any

type relay struct {
	inbox, events                                            string
	authorization                                            string
	client                                                   *http.Client // the receive stream: no timeout
	sender                                                   *http.Client // one POST at a time
	mu                                                       sync.Mutex
	responses                                                map[any]frame
	watch                                                    bool
	opened                                                   chan error // one value: nil once the stream is open
	authMu                                                   sync.Mutex
	headerOnly, legacyQuery, warnedQuery, allowQueryFallback bool
	clientLabel                                              string
	streamMu                                                 sync.Mutex
	stream                                                   io.ReadCloser
	receiveGeneration                                        uint64

	attempts, retryBaseMs, retryMaxMs, sendTimeoutMs, openTimeoutMs int
}

func insecureFromEnv(value string) bool {
	value = strings.ToLower(strings.Trim(value, " \t\r\n\v\f"))
	switch value {
	case "1", "true", "yes", "on":
		return true
	case "", "0", "false", "no", "off":
		return false
	default:
		fmt.Fprintln(os.Stderr, "MCP_INSECURE accepts 1, true, yes, or on to skip TLS verification; unknown value ignored.")
		return false
	}
}

func newRelay(inbox, events, authorization string) *relay {
	tr := &http.Transport{}
	if insecureFromEnv(os.Getenv("MCP_INSECURE")) {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	r := &relay{
		clientLabel:        processLabel,
		allowQueryFallback: os.Getenv("MCP_ALLOW_QUERY_FALLBACK") == "1",
		authorization:      authorization,
		inbox:              inbox, events: events, client: &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, responses: map[any]frame{},
		opened:        make(chan error, 1),
		attempts:      setting("MCP_SEND_ATTEMPTS", 5, 1),
		retryBaseMs:   setting("MCP_RETRY_BASE_MS", 500, 0),
		retryMaxMs:    setting("MCP_RETRY_MAX_MS", 10000, 0),
		sendTimeoutMs: setting("MCP_SEND_TIMEOUT_MS", 30000, 1),
		openTimeoutMs: setting("MCP_OPEN_TIMEOUT_MS", 10000, 0),
	}
	r.sender = &http.Client{
		Transport: tr,
		Timeout:   time.Duration(r.sendTimeoutMs) * time.Millisecond,
		// Following a redirect would send the frame a second time.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return r
}

type deadlineBody struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (body *deadlineBody) Close() error {
	defer body.cancel()
	return body.ReadCloser.Close()
}

// The receive stream and sender share one authentication decision for this run.
func (r *relay) do(client *http.Client, request *http.Request) (*http.Response, error) {
	ctx := request.Context()
	var deadlineCancel context.CancelFunc
	if client == r.sender {
		ctx, deadlineCancel = context.WithTimeout(ctx, time.Duration(r.sendTimeoutMs)*time.Millisecond)
	}
	defer func() {
		if deadlineCancel != nil {
			deadlineCancel()
		}
	}()
	labelRetried := false
	for attempt := 0; attempt < 3; attempt++ {
		r.authMu.Lock()
		header := !r.legacyQuery || r.headerOnly
		label := r.clientLabel
		r.authMu.Unlock()
		current := request.Clone(ctx)
		address := *request.URL
		current.URL = &address
		if label != "" {
			query := current.URL.Query()
			query.Set("client", label)
			current.URL.RawQuery = query.Encode()
		}
		if request.Body != nil {
			if request.GetBody == nil {
				return nil, errors.New("relay request body cannot be replayed")
			}
			body, err := request.GetBody()
			if err != nil {
				return nil, err
			}
			current.Body = body
		}
		if header {
			current.Header.Set("Authorization", r.authorization)
		} else {
			current.Header.Del("Authorization")
			query := current.URL.Query()
			query.Set("token", strings.TrimPrefix(r.authorization, "Bearer "))
			current.URL.RawQuery = query.Encode()
		}
		response, err := client.Do(current)
		if err != nil {
			return nil, err
		}
		if response.StatusCode == 400 && label == "" && !labelRetried {
			body, readErr := io.ReadAll(io.LimitReader(response.Body, 16385))
			response.Body = struct {
				io.Reader
				io.Closer
			}{io.MultiReader(bytes.NewReader(body), response.Body), response.Body}
			var refusal map[string]json.RawMessage
			var code string
			if readErr == nil && len(body) <= 16384 && json.Unmarshal(body, &refusal) == nil && json.Unmarshal(refusal["error"], &code) == nil && code == "client_label_required" {
				r.authMu.Lock()
				if r.clientLabel == "" {
					r.clientLabel = randomLabel()
				}
				r.authMu.Unlock()
				labelRetried = true
				if request.Method != http.MethodPost || r.reconnect() == nil {
					response.Body.Close()
					continue
				}
			}
		}
		bearer := response.StatusCode == 401 && regexp.MustCompile(`(?i)(?:^|,)\s*Bearer(?:\s|,|$)`).MatchString(strings.Join(response.Header.Values("WWW-Authenticate"), ","))
		r.authMu.Lock()
		if header && response.StatusCode/100 == 2 || bearer {
			r.headerOnly = true
		}
		retry := attempt == 0 && header && response.StatusCode == 401 && r.allowQueryFallback && !r.headerOnly && ctx.Err() == nil
		r.authMu.Unlock()
		if !retry {
			if deadlineCancel != nil {
				response.Body = &deadlineBody{response.Body, deadlineCancel}
				deadlineCancel = nil
			}
			return response, nil
		}
		response.Body.Close()
		r.authMu.Lock()
		if r.headerOnly || ctx.Err() != nil {
			r.authMu.Unlock()
			return response, nil
		}
		r.legacyQuery = true
		if !r.warnedQuery {
			r.warnedQuery = true
			fmt.Fprintln(os.Stderr, "warning: the session token is now sent in the request address, where servers and proxies may log it.")
		}
		r.authMu.Unlock()
	}
	return nil, errors.New("relay authentication did not settle")
}

func (r *relay) readSSE() {
	r.streamMu.Lock()
	generation := r.receiveGeneration
	r.streamMu.Unlock()
	r.readSSEFor(generation, r.opened)
}

func (r *relay) readSSEFor(generation uint64, opened chan error) {
	req, err := http.NewRequest(http.MethodGet, r.events, nil)
	if err != nil {
		opened <- errors.New("invalid relay address")
		return
	}
	req.Header.Set("Authorization", r.authorization)
	resp, err := r.do(r.client, req)
	if err != nil {
		opened <- fmt.Errorf("could not open the event stream (%s)", reasonOf(err, strings.TrimPrefix(r.authorization, "Bearer ")))
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		err := fmt.Errorf("the relay refused the event stream (HTTP %d)", resp.StatusCode)
		if why := hint(resp.StatusCode); why != "" {
			err = fmt.Errorf("%w: %s", err, why)
		}
		opened <- err
		return
	}
	r.streamMu.Lock()
	if generation != r.receiveGeneration {
		r.streamMu.Unlock()
		return
	}
	r.stream = resp.Body
	r.streamMu.Unlock()
	opened <- nil
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 1024*1024), 8*1024*1024)
	for sc.Scan() {
		r.streamMu.Lock()
		current := generation == r.receiveGeneration
		r.streamMu.Unlock()
		if !current {
			return
		}
		line := sc.Text()
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var f frame
		if json.Unmarshal([]byte(line[6:]), &f) != nil {
			continue
		}
		if r.watch {
			b, _ := json.Marshal(f)
			fmt.Println(string(b))
			continue
		}
		if id, ok := f["id"]; ok {
			r.mu.Lock()
			r.responses[normID(id)] = f
			r.mu.Unlock()
		}
	}
}

func (r *relay) reconnect() error {
	r.streamMu.Lock()
	r.receiveGeneration++
	generation := r.receiveGeneration
	old := r.stream
	r.stream = nil
	r.streamMu.Unlock()
	if old != nil {
		old.Close()
	}
	opened := make(chan error, 1)
	go r.readSSEFor(generation, opened)
	select {
	case err := <-opened:
		return err
	case <-time.After(time.Duration(max(1000, r.openTimeoutMs)) * time.Millisecond):
		return errors.New("could not reopen the receive stream")
	}
}

// JSON numbers decode as float64; normalize ids so int/float keys match.
func normID(id any) any {
	if fv, ok := id.(float64); ok {
		return fmt.Sprintf("%v", fv)
	}
	return fmt.Sprintf("%v", id)
}

// waitOpen returns once the receive stream is open: a relay that does not hold
// frames for a late subscriber would drop the reply.
func (r *relay) waitOpen() {
	began := time.Now()
	time.Sleep(1 * time.Second) // let the subscription register (pings host: peer_joined)
	select {
	case err := <-r.opened:
		if err != nil {
			die(err.Error() + ". Nothing was sent.")
		}
	case <-time.After(time.Duration(r.openTimeoutMs)*time.Millisecond - time.Since(began)):
		fmt.Fprintf(os.Stderr, "warning: the event stream has not opened after %d ms; sending anyway, but the reply may be missed.\n", time.Since(began).Milliseconds())
	}
}

// fail reports a frame that did not get through, twice: on stderr for a person,
// and on stdout as the JSON-RPC error of a request that has an id. It exits.
func fail(f frame, reason string, status, attempts int, outcome, message, detail string) {
	if method, ok := f["method"].(string); ok && f["id"] != nil {
		data := frame{"reason": reason, "method": method, "attempts": attempts, "outcome": outcome}
		if status != 0 {
			data["status"] = status
		}
		out, _ := json.MarshalIndent(frame{"jsonrpc": "2.0", "id": f["id"],
			"error": frame{"code": -32000, "message": message, "data": data}}, "", "  ")
		fmt.Println(string(out))
	}
	if detail != "" {
		message += " (" + detail + ")"
	}
	die(message)
}

// post sends one frame, or reports why not and exits. It returns once the relay
// has accepted it, so the frames of one run always go out in order.
func (r *relay) post(f frame) {
	b, _ := json.Marshal(f)
	method, _ := f["method"].(string)
	if method == "" {
		method = "the frame"
	}
	for attempt := 1; ; attempt++ {
		req, err := http.NewRequest(http.MethodPost, r.inbox, bytes.NewReader(b))
		if err != nil {
			die("bad relay url")
		}
		req.Header.Set("content-type", "application/json")
		req.Header.Set("Authorization", r.authorization)
		// A fresh connection each time: a reused one can die under the POST and
		// turn a frame that was never sent into an unknown outcome.
		req.Close = true
		resp, err := r.do(r.sender, req)
		if err != nil {
			var ue *url.Error
			if errors.As(err, &ue) && ue.Timeout() {
				fail(f, "timeout", 0, attempt, "unknown", fmt.Sprintf("no answer to %s within %d ms. %s", method, r.sendTimeoutMs, unknown), "")
			}
			fail(f, "network", 0, attempt, "unknown", fmt.Sprintf("the connection failed while sending %s. %s", method, unknown), reasonOf(err, strings.TrimPrefix(r.authorization, "Bearer ")))
		}
		status := resp.StatusCode
		if status/100 == 2 {
			resp.Body.Close()
			return
		}

		// A body that is cut off or is not JSON cannot count as relay_busy.
		var answer struct {
			Error any `json:"error"`
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 65536))
		resp.Body.Close()
		busy := status == 503 && readErr == nil && json.Unmarshal(body, &answer) == nil && answer.Error == "relay_busy"
		if !busy {
			if status/100 == 4 && status != 408 {
				fail(f, "rejected", status, attempt, "not_accepted", fmt.Sprintf("the relay refused %s with HTTP %d. It was not accepted.", method, status), hint(status))
			}
			fail(f, "rejected", status, attempt, "unknown", fmt.Sprintf("the relay answered %s with HTTP %d. %s", method, status, unknown), "")
		}

		detail := ""
		if attempt < r.attempts {
			asked := retryAfterMs(resp.Header.Get("Retry-After"))
			if asked <= r.retryMaxMs {
				wait := max(asked, min(r.retryBaseMs<<min(attempt-1, 30), r.retryMaxMs))
				fmt.Fprintf(os.Stderr, "note: the relay is busy; sending %s again in %d ms (attempt %d of %d).\n", method, wait, attempt+1, r.attempts)
				time.Sleep(time.Duration(wait) * time.Millisecond)
				continue
			}
			detail = fmt.Sprintf("it asked for a wait of %d ms, above MCP_RETRY_MAX_MS", asked)
		}
		fail(f, "relay_busy", status, attempt, "not_accepted", fmt.Sprintf("the relay is busy and did not accept %s (attempts: %d). It is safe to send it again.", method, attempt), detail)
	}
}

func (r *relay) await(id any, timeout time.Duration) frame {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		r.mu.Lock()
		f, ok := r.responses[normID(id)]
		r.mu.Unlock()
		if ok {
			return f
		}
		time.Sleep(100 * time.Millisecond)
	}
	return nil
}

func main() {
	args := os.Args[1:]
	if len(args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: connect <url> {tools|call <name> [json]|send <frame>|watch}")
		os.Exit(2)
	}
	url, cmd, rest := args[0], args[1], args[2:]
	session, inbox, events, poll, authorization := endpoints(url)

	// Conformance hook — resolve and print, so this client can be asserted
	// against conformance/endpoints.json in CI like every other implementation
	// of this contract. Without it connect.go is never even COMPILED by any
	// test, let alone run, and drifts freely — which is what happened.
	if cmd == "--print-endpoints" {
		out, _ := json.Marshal(map[string]any{
			"session": session, "inbox": inbox, "events": events, "poll": poll,
			"headers": map[string]string{"authorization": authorization},
		})
		fmt.Println(string(out))
		return
	}

	r := newRelay(inbox, events, authorization)

	if cmd == "watch" {
		r.watch = true
		fmt.Fprintln(os.Stderr, "# watching (Ctrl-C to stop)")
		r.readSSE()
		if err := <-r.opened; err != nil {
			die(err.Error())
		}
		return
	}

	go r.readSSE()
	r.waitOpen()

	r.post(frame{"jsonrpc": "2.0", "id": 1, "method": "initialize",
		"params": frame{"protocolVersion": "2025-11-25", "capabilities": frame{},
			"clientInfo": frame{"name": "connect.go", "version": "1"}}})
	if r.await(1, 15*time.Second) == nil {
		die("no response — is the session live and the host connected?")
	}
	r.post(frame{"jsonrpc": "2.0", "method": "notifications/initialized"})

	var result frame
	switch cmd {
	case "tools":
		r.post(frame{"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
		result = r.await(2, 15*time.Second)
	case "call":
		if len(rest) == 0 {
			die("usage: connect <url> call <name> ['<json-args>']")
		}
		var arguments any = map[string]any{}
		if len(rest) > 1 {
			if json.Unmarshal([]byte(rest[1]), &arguments) != nil {
				die("invalid JSON args")
			}
		}
		r.post(frame{"jsonrpc": "2.0", "id": 3, "method": "tools/call",
			"params": frame{"name": rest[0], "arguments": arguments}})
		result = r.await(3, 15*time.Second)
	case "send":
		if len(rest) == 0 {
			die("usage: connect <url> send '<jsonrpc-frame>'")
		}
		var f frame
		if json.Unmarshal([]byte(rest[0]), &f) != nil {
			die("invalid JSON frame")
		}
		r.post(f)
		if id, ok := f["id"]; ok {
			result = r.await(id, 15*time.Second)
		}
	default:
		die("unknown command (use tools|call|send|watch)")
	}

	if result == nil {
		fmt.Println("(no response)")
		return
	}
	out, _ := json.MarshalIndent(result, "", "  ")
	fmt.Println(string(out))
}
