package main

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) { return f(request) }

type contextBody struct {
	context context.Context
	reader  *strings.Reader
}

func (body *contextBody) Read(bytes []byte) (int, error) {
	if err := body.context.Err(); err != nil {
		return 0, err
	}
	return body.reader.Read(bytes)
}
func (body *contextBody) Close() error { return nil }

func TestSendDeadlineIncludesReadingTheResponseBody(t *testing.T) {
	t.Setenv("MCP_SEND_TIMEOUT_MS", "1000")
	relay := newRelay("https://relay.example.test/inbox", "https://relay.example.test/events", "Bearer made-up-token")
	var requestContext context.Context
	relay.sender.Transport = roundTripFunc(func(request *http.Request) (*http.Response, error) {
		requestContext = request.Context()
		return &http.Response{StatusCode: 503, Header: make(http.Header), Body: &contextBody{request.Context(), strings.NewReader(`{"error":"relay_busy"}`)}}, nil
	})
	request, err := http.NewRequest(http.MethodPost, relay.inbox, strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	response, err := relay.do(relay.sender, request)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal("response body was cancelled before the busy decision could read it:", err)
	}
	if string(body) != `{"error":"relay_busy"}` {
		t.Fatalf("unexpected body: %s", body)
	}
	if requestContext.Err() != nil {
		t.Fatal("deadline ended before response close")
	}
	response.Body.Close()
	if requestContext.Err() == nil {
		t.Fatal("response close did not release the deadline")
	}
}
