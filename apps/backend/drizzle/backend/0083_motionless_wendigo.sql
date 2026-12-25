ALTER TABLE `project` ADD `node_id` text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE `project` ADD `local_path` text;