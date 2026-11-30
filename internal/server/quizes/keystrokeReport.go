package quizes

import (
	"context"
	"math"
	"net/http"
	"sort"

	"github.com/kw3a/spotted-server/internal/server/shared"
)

type KeyStrokeReportStorage interface {
	SelectStrokeWindows(ctx context.Context, participationID string) ([]shared.StrokeWindow, error)
}

type KeyStrokeReportInput struct{ ParticipationID string }

func GetKeyStrokeReportInput(r *http.Request) (KeyStrokeReportInput, error) {
	participationID := r.FormValue("participationID")
	if err := shared.ValidateUUID(participationID); err != nil {
		return KeyStrokeReportInput{}, err
	}
	return KeyStrokeReportInput{ParticipationID: participationID}, nil
}

type keystrokeReportInputFn func(*http.Request) (KeyStrokeReportInput, error)

func CreateKeyStrokeReportHandler(templ shared.TemplatesRepo, storage KeyStrokeReportStorage, inputFn keystrokeReportInputFn) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		input, err := inputFn(r)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		windows, err := storage.SelectStrokeWindows(r.Context(), input.ParticipationID)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if err := templ.Render(w, "keystrokeReport", AnalyzeKeystrokes(windows, input.ParticipationID)); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		}
	}
}

type AnalysisPoint struct {
	WindowIndex    int     `json:"windowIndex"`
	Score          float64 `json:"score"`
	IsProfile      bool    `json:"isProfile"`
	IsSuspicious   bool    `json:"isSuspicious"`
	IsInsufficient bool    `json:"isInsufficient"`
	HasGapBefore   bool    `json:"hasGapBefore"`
	StrokeCount    int32   `json:"strokeCount"`
	StartAt        int64   `json:"startAt"`
	EndAt          int64   `json:"endAt"`
}

type KeystrokeReportData struct {
	Points          []AnalysisPoint `json:"points"`
	ParticipationID string
}

const (
	strokeWindowInterval = 3 * 60
	minimumRobustStrokes = 10
	baselineWindows      = 3
	smdThreshold         = 0.8
	madToSigma           = 1.4826
)

func medianInt(values []int32) int32 {
	sorted := append([]int32(nil), values...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	middle := len(sorted) / 2
	if len(sorted)%2 == 1 {
		return sorted[middle]
	}
	return (sorted[middle-1] + sorted[middle]) / 2
}

// referenceProfile summarizes the baseline windows feature by feature: the
// median of their medians and the median of their MADs.
func referenceProfile(windows []shared.StrokeWindow, indexes []int) shared.StrokeWindow {
	medians := make([][]int32, 5)
	mads := make([][]int32, 5)
	for _, index := range indexes {
		w := windows[index]
		windowMedians := [...]int32{w.UdMedian, w.Du1Median, w.Du2Median, w.DdMedian, w.UuMedian}
		windowMads := [...]int32{w.UdMad, w.Du1Mad, w.Du2Mad, w.DdMad, w.UuMad}
		for feature := range windowMedians {
			medians[feature] = append(medians[feature], windowMedians[feature])
			mads[feature] = append(mads[feature], windowMads[feature])
		}
	}
	return shared.StrokeWindow{
		UdMedian:  medianInt(medians[0]),
		Du1Median: medianInt(medians[1]),
		Du2Median: medianInt(medians[2]),
		DdMedian:  medianInt(medians[3]),
		UuMedian:  medianInt(medians[4]),
		UdMad:     medianInt(mads[0]),
		Du1Mad:    medianInt(mads[1]),
		Du2Mad:    medianInt(mads[2]),
		DdMad:     medianInt(mads[3]),
		UuMad:     medianInt(mads[4]),
	}
}

// smdScore averages the standardized median deviation of each interval family
// against the reference profile, using the median absolute deviation as the
// scale. Long pauses are deliberately left out of the score.
func smdScore(profile, window shared.StrokeWindow) (float64, bool) {
	features := [...]struct{ profileMedian, profileMad, windowMedian int32 }{
		{profile.UdMedian, profile.UdMad, window.UdMedian},
		{profile.Du1Median, profile.Du1Mad, window.Du1Median},
		{profile.Du2Median, profile.Du2Mad, window.Du2Median},
		{profile.DdMedian, profile.DdMad, window.DdMedian},
		{profile.UuMedian, profile.UuMad, window.UuMedian},
	}
	sum, count := 0.0, 0
	for _, feature := range features {
		scale := madToSigma * float64(feature.profileMad)
		if scale == 0 {
			continue
		}
		sum += math.Abs(float64(feature.profileMedian)-float64(feature.windowMedian)) / scale
		count++
	}
	if count == 0 {
		return 0, false
	}
	return sum / float64(count), true
}

func windowTimes(w shared.StrokeWindow) (int64, int64) {
	if w.FeatureVersion > 0 && w.WindowStartMs > 0 && w.WindowEndMs >= w.WindowStartMs {
		return int64(w.WindowStartMs / 1000), int64(w.WindowEndMs / 1000)
	}
	end := w.CreatedAt.Unix()
	return end - strokeWindowInterval, end
}

func windowOrderTimes(w shared.StrokeWindow) (int64, int64) {
	if w.FeatureVersion > 0 && w.WindowStartMs > 0 && w.WindowEndMs >= w.WindowStartMs {
		return int64(w.WindowStartMs), int64(w.WindowEndMs)
	}
	end := w.CreatedAt.UnixMilli()
	return end - int64(strokeWindowInterval)*1000, end
}

func AnalyzeKeystrokes(windows []shared.StrokeWindow, participationID string) KeystrokeReportData {
	sort.SliceStable(windows, func(i, j int) bool {
		startI, endI := windowOrderTimes(windows[i])
		startJ, endJ := windowOrderTimes(windows[j])
		if startI != startJ {
			return startI < startJ
		}
		if endI != endJ {
			return endI < endJ
		}
		return windows[i].ID < windows[j].ID
	})
	points := make([]AnalysisPoint, 0, len(windows))
	validIndexes := make([]int, 0)
	for i, w := range windows {
		start, end := windowTimes(w)
		p := AnalysisPoint{WindowIndex: i, StrokeCount: w.StrokeAmount, StartAt: start, EndAt: end}
		p.IsInsufficient = w.FeatureVersion != 1 || w.StrokeAmount < minimumRobustStrokes || end <= start
		if i > 0 {
			_, previousEnd := windowTimes(windows[i-1])
			p.HasGapBefore = start-previousEnd > strokeWindowInterval+30
		}
		if !p.IsInsufficient {
			validIndexes = append(validIndexes, i)
		}
		points = append(points, p)
	}
	if len(validIndexes) < baselineWindows {
		return KeystrokeReportData{Points: points, ParticipationID: participationID}
	}

	// The reference profile is the median of the first baseline windows, feature
	// by feature, so it does not depend on how busy any single window was.
	baseline := validIndexes[:baselineWindows]
	profile := referenceProfile(windows, baseline)
	for _, index := range baseline {
		points[index].IsProfile = true
	}
	for _, index := range validIndexes[baselineWindows:] {
		point := &points[index]
		score, ok := smdScore(profile, windows[index])
		if !ok {
			point.IsInsufficient = true
			continue
		}
		point.Score = score
		point.IsSuspicious = score > smdThreshold
	}
	return KeystrokeReportData{Points: points, ParticipationID: participationID}
}
