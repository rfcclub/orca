package value

import "testing"

func Test_value_two(t *testing.T) {
	if got := Value(); got != 2 {
		t.Errorf("Value() = %d, want 2", got)
	}
}
