package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/appthrust/appserver-go/apphealth"
	"github.com/appthrust/appserver-go/appserver/identity"
	pgtest "github.com/appthrust/appserver-go/appserver/pgstore/testutil"
	"github.com/appthrust/appserver-go/appserver/platformclient"
	"github.com/appthrust/knowledge/cmd/server/internal/domain"
	"github.com/stretchr/testify/require"
)

func TestStandaloneRefusesExternalImportsEvenWhenDisconnected(t *testing.T) {
	db, options, _, platform, _ := fixture(t)
	auth, err := identity.New(identity.Trust{})
	require.NoError(t, err)
	h := New(db, auth, platform, options)
	source := createEsaSource(t, h)
	options.LocalOnly = true
	h = New(db, auth, platform, options)
	for _, tc := range []struct{ path, body string }{
		{"/sources", `{"type":"notion","collection":"manual","config":{"token":"synthetic"}}`},
		{"/sources/" + source.ID + "/sync", `{}`},
	} {
		w := call(t, h, "POST", tc.path, tc.body, jwt("admin"))
		require.Equal(t, http.StatusForbidden, w.Code)
		require.Contains(t, w.Body.String(), "external_sources_disabled")
	}
	w := call(t, h, "POST", "/documents", `{"collection":"manual","title":"Fictional","content":"Travel deadline"}`, jwt("admin"))
	require.Equal(t, http.StatusOK, w.Code)
	w = call(t, h, "POST", "/search", `{"query":"deadline"}`, jwt("admin"))
	require.Contains(t, w.Body.String(), `"title":"Fictional"`)
}

func TestResponsesAnswer(t *testing.T) {
	db, options, keyAuth, adminClient, assertion := fixture(t)
	issuer := pgtest.NewOIDCIssuer(t)
	auth, err := identity.New(identity.Trust{OIDCIssuer: issuer.Server.URL, OIDCCAPEM: issuer.CAPEM, OIDCAudiences: []string{"appthrust-platform-api"}})
	require.NoError(t, err)
	user := issuer.Bearer(t)
	platform := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != user || r.URL.Path != "/api/v1/projects/pj-test/access" {
			t.Error("access check did not use the signed-in member")
		}
		_, _ = io.WriteString(w, `{"member":true,"roles":["Viewer"],"actions":[]}`)
	}))
	defer platform.Close()
	client := platformclient.New(platform.URL, "pj-test")
	options.Health = &HealthEvidence{}
	t.Setenv("KNOWLEDGE_LLM_MODE", "synthetic-responses")
	t.Setenv("KNOWLEDGE_LLM_URL", "http://legacy.invalid")
	t.Setenv("KNOWLEDGE_LLM_MODEL", "")
	t.Setenv("OPENAI_BASE_URL", "https://ai-gateway.aigw-pj-test.svc:9443/v1")
	t.Setenv("OPENAI_API_KEY", "test-virtual-key")
	options.LLM, err = domain.LLMFromEnv(options.ProjectID)
	require.NoError(t, err)
	var calls atomic.Int32
	gateway := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") != "Bearer test-virtual-key" || r.URL.Path != "/v1/responses" {
			t.Error("wrong inference identity or route")
		}
		var req struct{ Input string }
		if json.NewDecoder(r.Body).Decode(&req) != nil || !strings.Contains(req.Input, "旅費規程 第8条") || !strings.Contains(req.Input, "出張終了後14日以内") || strings.Contains(req.Input, "非公開資料") {
			t.Error("unexpected retrieval scope")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"type\":\"response.output_text.delta\",\"delta\":\"出張終了後14日以内です。[1]\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n")
	}))
	defer gateway.Close()
	options.LLM.BaseURL, options.LLM.Client = gateway.URL+"/v1", gateway.Client()
	member := New(db, auth, client, options)
	machine := New(db, keyAuth, client, options)
	const question = `{"query":"出張の精算は何日以内に行う必要がありますか？"}`
	require.Equal(t, 401, call(t, member, "POST", "/answer", question, "").Code)
	require.Equal(t, 403, call(t, machine, "POST", "/answer", question, assertion).Code)
	require.Equal(t, 403, call(t, machine, "POST", "/search", `{"query":"出張","expand":true}`, assertion).Code)
	admin, err := identity.New(identity.Trust{})
	require.NoError(t, err)
	writer := New(db, admin, adminClient, options)
	require.Equal(t, 200, call(t, writer, "POST", "/collections", `{"name":"private","visibility":{"groups":["hr"]}}`, jwt("admin")).Code)
	require.Equal(t, 200, call(t, writer, "POST", "/documents", `{"collection":"private","title":"非公開資料","content":"出張の精算は架空の条件に基づきます。"}`, jwt("admin")).Code)
	w := call(t, member, "POST", "/answer", question, user)
	require.Equal(t, 200, w.Code)
	require.Contains(t, w.Body.String(), "回答できません")
	require.Contains(t, w.Body.String(), "event: done")
	require.NotContains(t, w.Body.String(), "event: citation")
	require.Zero(t, calls.Load())
	require.Equal(t, apphealth.StateUnknown, options.Health.Ask.Check(t.Context()).State)
	w = call(t, machine, "POST", "/documents", `{"collection":"manual","title":"旅費規程 第8条","content":"出張の精算は出張終了後14日以内に行う。"}`, assertion)
	require.Equal(t, 200, w.Code, w.Body.String())
	w = call(t, member, "POST", "/answer", question, user)
	require.Equal(t, 200, w.Code, w.Body.String())
	body := w.Body.String()
	require.Contains(t, body, `"title":"旅費規程 第8条"`)
	require.Contains(t, body, `"text":"出張終了後14日以内です。[1]"`)
	require.NotContains(t, body, "非公開資料")
	require.NotContains(t, body, "test-virtual-key")
	require.Less(t, strings.Index(body, "event: citation"), strings.Index(body, "event: token"))
	require.True(t, strings.HasSuffix(body, "event: done\ndata: {}\n\n"))
	t.Setenv("OPENAI_API_KEY", "")
	t.Setenv("OPENAI_BASE_URL", "")
	options.LLM, err = domain.LLMFromEnv(options.ProjectID)
	require.NoError(t, err)
	withoutAI := New(db, auth, client, options)
	require.Equal(t, 503, call(t, withoutAI, "POST", "/answer", question, user).Code)
	w = call(t, withoutAI, "POST", "/search", question, user)
	require.Equal(t, 200, w.Code)
	require.Contains(t, w.Body.String(), "旅費規程 第8条")
	require.NotContains(t, w.Body.String(), "非公開資料")
	require.Equal(t, int32(1), calls.Load())
}
