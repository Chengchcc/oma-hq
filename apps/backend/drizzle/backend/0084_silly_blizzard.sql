CREATE TABLE `resource_delivery` (
	`id` text PRIMARY KEY NOT NULL,
	`resource` text NOT NULL,
	`source_node` text NOT NULL,
	`target_node` text NOT NULL,
	`dest_path` text NOT NULL,
	`status` text NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	`sha256` text,
	`actor` text,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_resource_delivery_dedup` ON `resource_delivery` (`resource`,`target_node`,`sha256`);--> statement-breakpoint
CREATE INDEX `idx_resource_delivery_created` ON `resource_delivery` (`created_at`);--> statement-breakpoint
ALTER TABLE `artifact` ADD `node_id` text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE `artifact` ADD `node_path` text;--> statement-breakpoint
ALTER TABLE `workflow_execution` ADD `node_id` text;