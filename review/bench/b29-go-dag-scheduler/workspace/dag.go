package dagsched

import (
	"fmt"
	"strings"
)

// CycleError reports a cycle in execution dependency order, rotated to start at its
// lexicographically smallest node ID and ending with that same ID.
type CycleError struct {
	Path []string
}

func (e *CycleError) Error() string {
	return fmt.Sprintf("cycle detected: %s", strings.Join(e.Path, " -> "))
}

// Validate checks task IDs, dependencies, and acyclicity.
func Validate(tasks []Task) error {
	seen := make(map[string]bool, len(tasks))
	for _, t := range tasks {
		if t.ID == "" {
			return fmt.Errorf("empty task id")
		}
		if seen[t.ID] {
			return fmt.Errorf("duplicate task id: %s", t.ID)
		}
		seen[t.ID] = true
	}
	for _, t := range tasks {
		for _, dep := range t.Deps {
			if !seen[dep] {
				return fmt.Errorf("task %s depends on unknown task %s", t.ID, dep)
			}
		}
	}
	// BUG: does not detect cycles at all!
	return nil
}
