DROP INDEX `labels_seed_state_name_idx`;--> statement-breakpoint
CREATE INDEX `labels_seed_state_name_idx` ON `labels` (`seed_state`,"name" collate nocase,`slug`);