ALTER TABLE `eval_case_result` ADD `output_text` text;--> statement-breakpoint
ALTER TABLE `eval_case_result` ADD `artifacts_json` text;--> statement-breakpoint
ALTER TABLE `eval_run` ADD `skill_mode` text;