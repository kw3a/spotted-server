-- +goose Up
ALTER TABLE stroke_window
  DROP COLUMN long_pause_permille,
  DROP COLUMN ud_mean,
  DROP COLUMN ud_std_dev,
  DROP COLUMN du1_mean,
  DROP COLUMN du1_std_dev,
  DROP COLUMN du2_mean,
  DROP COLUMN du2_std_dev,
  DROP COLUMN dd_mean,
  DROP COLUMN dd_std_dev,
  DROP COLUMN uu_mean,
  DROP COLUMN uu_std_dev;

-- +goose Down
ALTER TABLE stroke_window
  ADD COLUMN ud_mean INT NOT NULL DEFAULT 0,
  ADD COLUMN ud_std_dev INT NOT NULL DEFAULT 0,
  ADD COLUMN du1_mean INT NOT NULL DEFAULT 0,
  ADD COLUMN du1_std_dev INT NOT NULL DEFAULT 0,
  ADD COLUMN du2_mean INT NOT NULL DEFAULT 0,
  ADD COLUMN du2_std_dev INT NOT NULL DEFAULT 0,
  ADD COLUMN dd_mean INT NOT NULL DEFAULT 0,
  ADD COLUMN dd_std_dev INT NOT NULL DEFAULT 0,
  ADD COLUMN uu_mean INT NOT NULL DEFAULT 0,
  ADD COLUMN uu_std_dev INT NOT NULL DEFAULT 0,
  ADD COLUMN long_pause_permille INT NOT NULL DEFAULT 0;
