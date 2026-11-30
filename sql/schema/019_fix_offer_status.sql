-- +goose Up
UPDATE offer SET status = 1 WHERE status IS NULL;
ALTER TABLE offer MODIFY COLUMN status INT NOT NULL DEFAULT 1;

-- +goose Down
ALTER TABLE offer MODIFY COLUMN status INT;
