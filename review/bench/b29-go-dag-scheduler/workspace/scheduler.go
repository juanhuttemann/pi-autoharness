package dagsched

import (
	"context"
	"sync"
	"time"
)

type FailureMode int

const (
	ModeFailFast FailureMode = iota
	ModeContinueOnError
)

type Status string

const (
	StatusSucceeded Status = "succeeded"
	StatusFailed    Status = "failed"
	StatusSkipped   Status = "skipped"
	StatusCanceled  Status = "canceled"
)

type Task struct {
	ID         string
	Deps       []string
	Priority   int
	MaxRetries int
	Run        func(ctx context.Context) error
}

type Config struct {
	MaxConcurrency int
	Mode           FailureMode
	BaseBackoff    time.Duration
	Clock          Clock
}

type TaskResult struct {
	ID           string
	Status       Status
	Attempts     int
	Err          error
	StartedOrder int
}

// Execute validates and runs the DAG of tasks according to cfg.
func Execute(ctx context.Context, tasks []Task, cfg Config) (map[string]TaskResult, error) {
	if err := Validate(tasks); err != nil {
		return nil, err
	}
	if cfg.MaxConcurrency <= 0 {
		cfg.MaxConcurrency = 1
	}
	if cfg.Clock == nil {
		cfg.Clock = RealClock{}
	}

	byID := make(map[string]Task, len(tasks))
	for _, t := range tasks {
		byID[t.ID] = t
	}
	results := make(map[string]TaskResult, len(tasks))
	done := make(map[string]bool, len(tasks))
	order := 0

	// BUGS: ignores Priority, races on results map when concurrent, ignores FailFast cancel,
	// does not mark transitive dependents skipped properly, uses linear sleep ignoring ctx.
	for len(done) < len(tasks) {
		var ready []Task
		for _, t := range tasks {
			if done[t.ID] {
				continue
			}
			ok := true
			for _, d := range t.Deps {
				if !done[d] {
					ok = false
					break
				}
			}
			if ok {
				ready = append(ready, t)
			}
		}
		if len(ready) == 0 {
			break
		}
		var wg sync.WaitGroup
		sem := make(chan struct{}, cfg.MaxConcurrency)
		for _, t := range ready {
			wg.Add(1)
			sem <- struct{}{}
			order++
			ord := order
			go func(task Task, startOrd int) {
				defer wg.Done()
				defer func() { <-sem }()
				var err error
				attempts := 0
				for a := 0; a <= task.MaxRetries; a++ {
					attempts++
					err = task.Run(ctx)
					if err == nil {
						break
					}
					if a < task.MaxRetries && cfg.BaseBackoff > 0 {
						time.Sleep(cfg.BaseBackoff)
					}
				}
				st := StatusSucceeded
				if err != nil {
					st = StatusFailed
				}
				results[task.ID] = TaskResult{ID: task.ID, Status: st, Attempts: attempts, Err: err, StartedOrder: startOrd}
			}(t, ord)
		}
		wg.Wait()
		for _, t := range ready {
			done[t.ID] = true
		}
	}
	return results, nil
}
