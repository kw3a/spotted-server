package offerstest

import (
	"testing"

	"github.com/kw3a/spotted-server/internal/server/offers"
)

func validProblemJ(memoryLimit string) offers.ProblemJ {
	return offers.ProblemJ{
		Title:       "Problema",
		Description: "Descripción del problema",
		TimeLimit:   "1000",
		MemoryLimit: memoryLimit,
		TestCases:   []offers.TestCaseJ{{Input: "1", Output: "1"}},
		Examples:    []offers.ExampleJ{{Input: "1", Output: "1"}},
	}
}

func TestValidateProblemMemoryLimit(t *testing.T) {
	cases := []struct {
		name    string
		input   string
		wantKB  int32
		wantErr bool
	}{
		{"minimum", "100", 102400, false},
		{"default", "300", 307200, false},
		{"maximum", "500", 512000, false},
		{"below minimum", "64", 0, true},
		{"above maximum", "600", 0, true},
		{"not a multiple of the step", "256", 0, true},
		{"empty", "", 0, true},
		{"not a number", "abc", 0, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p, err := offers.ValidateProblem(validProblemJ(tc.input))
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for %q", tc.input)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if p.MemoryLimit != tc.wantKB {
				t.Errorf("expected %d KB, got %d", tc.wantKB, p.MemoryLimit)
			}
		})
	}
}
