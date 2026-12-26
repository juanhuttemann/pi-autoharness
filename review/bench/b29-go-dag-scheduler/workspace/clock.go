package dagsched

import (
	"context"
	"time"
)

// Clock abstracts sleep/time so retries can be tested deterministically.
type Clock interface {
	Now() time.Time
	Sleep(ctx context.Context, d time.Duration) error
}

// RealClock uses the standard library time package.
type RealClock struct{}

func (RealClock) Now() time.Time { return time.Now() }

func (RealClock) Sleep(ctx context.Context, d time.Duration) error {
	// BUG: ignores ctx cancellation!
	time.Sleep(d)
	return nil
}
