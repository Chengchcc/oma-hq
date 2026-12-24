CREATE TABLE `node` (
	`node_id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text DEFAULT 'remote' NOT NULL,
	`hostname` text DEFAULT '' NOT NULL,
	`os` text DEFAULT 'linux' NOT NULL,
	`arch` text DEFAULT 'x64' NOT NULL,
	`version` text DEFAULT '' NOT NULL,
	`token_hash` text,
	`capabilities_json` text DEFAULT '[]' NOT NULL,
	`harnesses_json` text DEFAULT '[]' NOT NULL,
	`roots_json` text DEFAULT '[]' NOT NULL,
	`max_concurrent_runs` integer DEFAULT 4 NOT NULL,
	`status` text DEFAULT 'offline' NOT NULL,
	`last_seen_at` integer,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_node_status` ON `node` (`status`);--> statement-breakpoint
CREATE INDEX `idx_node_kind` ON `node` (`kind`);--> statement-breakpoint
CREATE TABLE `node_pairing_token` (
	`token_id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`label` text DEFAULT '' NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	`used_by_node_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `node_pairing_token_token_hash_unique` ON `node_pairing_token` (`token_hash`);--> statement-breakpoint
CREATE INDEX `idx_node_pairing_expires` ON `node_pairing_token` (`expires_at`);--> statement-breakpoint
ALTER TABLE `agent_run` ADD `node_id` text;--> statement-breakpoint
ALTER TABLE `coding_terminal` ADD `node_id` text;--> statement-breakpoint
ALTER TABLE `workspace` ADD `node_id` text;