package domain

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
)

const ergoModel = "global.amazon.ergo-1.0"

// Select the protocol independently of key presence. Disconnecting an app
// must not silently resume a legacy caller-authenticated gateway connection.
func applicationLLM(projectID string) (*LLM, error) {
	base, key := os.Getenv("OPENAI_BASE_URL"), os.Getenv("OPENAI_API_KEY")
	if base == "" && key == "" {
		return nil, nil
	}
	// Release supplies a Project-local HTTPS endpoint including /v1 and
	// mounts its CA via SSL_CERT_FILE. Never send a key to a custom origin.
	if projectID == "" || base != "https://ai-gateway.aigw-"+projectID+".svc:9443/v1" || key == "" || strings.ContainsAny(key, " \r\n\t") {
		return nil, errors.New("invalid Project AI Gateway application connection")
	}
	if model := os.Getenv("KNOWLEDGE_LLM_MODEL"); model != "" && model != ergoModel {
		return nil, errors.New("the application connection requires " + ergoModel)
	}
	return &LLM{Provider: "gateway", BaseURL: base, Model: ergoModel, Client: HTTPClient(), virtualKey: key}, nil
}

func (l *LLM) UsesResponses() bool { return l.virtualKey != "" }

// Expand and rerank use non-streaming completions. Only the assistant's
// output_text is public; reasoning and other output items are not answers.
func responseText(r io.Reader) (string, error) {
	var response struct {
		Status string `json:"status"`
		Output []struct {
			Type, Role string
			Content    []struct{ Type, Text string }
		} `json:"output"`
	}
	if json.NewDecoder(r).Decode(&response) != nil || response.Status != "completed" {
		return "", errors.New("invalid LLM response")
	}
	var out strings.Builder
	for _, item := range response.Output {
		if item.Type == "message" && item.Role == "assistant" {
			for _, part := range item.Content {
				if part.Type == "output_text" {
					out.WriteString(part.Text)
				}
			}
		}
	}
	if out.Len() == 0 {
		return "", errors.New("empty LLM response")
	}
	return out.String(), nil
}

// Each SSE event can have multiple data lines. Neither EOF nor Chat's
// [DONE] sentinel proves that a Responses stream completed successfully.
func streamResponses(scanner *bufio.Scanner, emit func(string) error) error {
	var data []byte
	var wroteText bool
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) != 0 {
			if value, ok := bytes.CutPrefix(line, []byte("data:")); ok {
				if len(data)+len(value) > 1<<20 {
					return errors.New("LLM event too large")
				}
				data = append(data, value...)
				data = append(data, '\n')
			}
			continue
		}
		if len(data) == 0 {
			continue
		}
		var event struct {
			Type     string          `json:"type"`
			Delta    json.RawMessage `json:"delta"`
			Response struct {
				Status string `json:"status"`
			} `json:"response"`
		}
		if json.Unmarshal(data, &event) != nil || event.Type == "" {
			return errors.New("invalid LLM stream")
		}
		data = data[:0]
		switch event.Type {
		case "response.output_text.delta":
			var text string
			if json.Unmarshal(event.Delta, &text) != nil || bytes.Equal(event.Delta, []byte("null")) {
				return errors.New("invalid LLM text delta")
			}
			if text != "" {
				if err := emit(text); err != nil {
					return err
				}
				wroteText = true
			}
		case "response.completed":
			if !wroteText || event.Response.Status != "completed" {
				return errors.New("incomplete LLM answer")
			}
			return nil
		case "error", "response.failed", "response.incomplete", "response.cancelled":
			return errors.New("LLM stream failed")
		}
	}
	if scanner.Err() != nil {
		return errors.New("LLM stream interrupted")
	}
	return errors.New("LLM stream ended before completion")
}
