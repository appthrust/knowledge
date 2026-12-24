package domain

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestResponsesApplicationConnection(t *testing.T) {
	const base = "https://ai-gateway.aigw-pj-test.svc:9443/v1"
	t.Setenv("KNOWLEDGE_LLM_MODE", "synthetic-responses")
	t.Setenv("KNOWLEDGE_LLM_URL", "http://legacy.svc")
	t.Setenv("KNOWLEDGE_LLM_MODEL", "")
	t.Setenv("OPENAI_BASE_URL", "")
	t.Setenv("OPENAI_API_KEY", "")
	llm, err := LLMFromEnv("pj-test")
	require.NoError(t, err)
	require.Nil(t, llm, "disconnect must not enable legacy Chat")
	t.Setenv("OPENAI_API_KEY", "test-virtual-key")
	for _, bad := range []string{"", "https://other.test/v1", "http://ai-gateway.aigw-pj-test.svc:9443/v1", base + "?project=other", strings.Replace(base, "pj-test", "pj-other", 1)} {
		t.Setenv("OPENAI_BASE_URL", bad)
		_, err := LLMFromEnv("pj-test")
		require.Error(t, err)
		require.NotContains(t, err.Error(), "test-virtual-key")
	}
	t.Setenv("OPENAI_BASE_URL", base)
	t.Setenv("KNOWLEDGE_LLM_MODEL", "other")
	_, err = LLMFromEnv("pj-test")
	require.Error(t, err)
	t.Setenv("KNOWLEDGE_LLM_MODEL", "")
	llm, err = LLMFromEnv("pj-test")
	require.NoError(t, err)
	calls := 0
	llm.Client.Transport = llmRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		require.Equal(t, base+"/responses", r.URL.String())
		require.Equal(t, "POST", r.Method)
		require.Equal(t, []string{"Bearer test-virtual-key"}, r.Header.Values("Authorization"))
		var input map[string]any
		require.NoError(t, json.NewDecoder(r.Body).Decode(&input))
		require.Len(t, input, 5)
		require.Equal(t, false, input["store"])
		require.Equal(t, "global.amazon.ergo-1.0", input["model"])
		require.NotEmpty(t, input["instructions"])
		require.NotContains(t, input["input"], "caller-token")
		if input["stream"] == true {
			require.Contains(t, input["input"], "旅費規程")
			require.NotContains(t, input["input"], "Excluded")
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream; charset=utf-8"}}, Body: io.NopCloser(strings.NewReader(
				": heartbeat\r\n\r\ndata: {\"type\":\"response.reasoning.delta\",\"delta\":\"internal\"}\n\n" +
					"event: response.output_text.delta\r\ndata: {\"type\":\"response.output_text.delta\",\r\ndata: \"delta\":\"14日以内 [1]\"}\r\n\r\n" +
					"data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n"))}, nil
		}
		require.Equal(t, false, input["stream"])
		text := `{"terms":["精算"]}`
		if calls == 3 {
			text = "[2,1]"
		}
		body, err := json.Marshal(text)
		require.NoError(t, err)
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"status":"completed","output":[{"type":"reasoning"},{"type":"message","role":"assistant","content":[{"type":"output_text","text":` + string(body) + `}]}]}`))}, nil
	})
	const caller = "Bearer caller-token"
	hits := []Hit{{Title: "旅費規程", Text: strings.Repeat("第8条：14日以内。", 400)}, {Title: "Excluded", Text: "outside budget"}}
	response, err := llm.Start(t.Context(), caller, "出張", hits)
	require.NoError(t, err)
	require.Equal(t, hits[:1], response.Citations)
	var text strings.Builder
	require.NoError(t, llm.StreamTokens(response, func(s string) error { text.WriteString(s); return nil }))
	require.Equal(t, "14日以内 [1]", text.String())
	terms, err := llm.Expand(t.Context(), caller, "出張")
	require.NoError(t, err)
	require.Equal(t, []string{"精算"}, terms)
	ranked, err := llm.Rerank(t.Context(), caller, "出張", []Hit{{DocumentID: "one"}, {DocumentID: "two"}}, nil)
	require.NoError(t, err)
	require.Equal(t, "two", ranked[0].DocumentID)
	require.Equal(t, 3, calls)
}

func TestResponsesStreamMustComplete(t *testing.T) {
	llm := &LLM{virtualKey: "test"}
	for _, last := range []string{"", "[DONE]", "broken", `{"type":"response.incomplete"}`, `{"type":"error"}`, `{"type":"response.failed"}`, `{"type":"response.completed","response":{"status":"failed"}}`} {
		stream := "data: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\ndata: " + last + "\n\n"
		answer := &AnswerStream{Body: io.NopCloser(strings.NewReader(stream))}
		require.Error(t, llm.StreamTokens(answer, func(string) error { return nil }), last)
	}
}
