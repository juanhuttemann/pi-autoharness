package dagsched

import (
	"context"
	"testing"
)

func TestBasicLinearDAG(t *testing.T) {
	var ran []string
	tasks := []Task{
		{ID: "a", Run: func(ctx context.Context) error { ran = append(ran, "a"); return nil }},
		{ID: "b", Deps: []string{"a"}, Run: func(ctx context.Context) error { ran = append(ran, "b"); return nil }},
	}
	res, err := Execute(context.Background(), tasks, Config{MaxConcurrency: 1})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res["a"].Status != StatusSucceeded || res["b"].Status != StatusSucceeded {
		t.Fatalf("unexpected statuses: %+v", res)
	}
	if len(ran) != 2 || ran[0] != "a" || ran[1] != "b" {
		t.Fatalf("unexpected order: %v", ran)
	}
}

func TestValidateUnknownDep(t *testing.T) {
	err := Validate([]Task{{ID: "a", Deps: []string{"missing"}}})
	if err == nil {
		t.Fatal("expected error for unknown dep")
	}
}
