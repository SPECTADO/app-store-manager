CREATE TABLE `app_stats` (
	`store_app_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`downloads_reason` text,
	`active_reason` text,
	`downloads_30d` integer,
	`downloads_days` integer,
	`downloads_as_of` text,
	`redownloads_30d` integer,
	`active_devices` integer,
	`active_days` integer,
	`active_as_of` text,
	`source` text,
	`error` text,
	`cursor` text NOT NULL,
	`computed_at` integer,
	`attempted_at` integer NOT NULL,
	`manual_at` integer,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`store_app_id`) REFERENCES `store_apps`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `app_stats_attempted_idx` ON `app_stats` (`attempted_at`);--> statement-breakpoint
CREATE TABLE `app_stats_daily` (
	`store_app_id` text NOT NULL,
	`metric` text NOT NULL,
	`date` text NOT NULL,
	`value` integer NOT NULL,
	`processing_date` text NOT NULL,
	`source` text NOT NULL,
	`fetched_at` integer NOT NULL,
	PRIMARY KEY(`store_app_id`, `metric`, `date`),
	FOREIGN KEY (`store_app_id`) REFERENCES `store_apps`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `app_stats_daily_date_idx` ON `app_stats_daily` (`date`);--> statement-breakpoint
ALTER TABLE `store_accounts` ADD `gcs_bucket_id` text;