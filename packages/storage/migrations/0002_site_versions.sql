ALTER TABLE operations ADD COLUMN expected_revision INTEGER CHECK (expected_revision > 0);
