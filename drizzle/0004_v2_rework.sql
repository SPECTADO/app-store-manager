CREATE TABLE `play_join_links` (
	`store_app_id` text NOT NULL,
	`track` text NOT NULL,
	`url` text NOT NULL,
	`updated_by_id` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`store_app_id`, `track`),
	FOREIGN KEY (`store_app_id`) REFERENCES `store_apps`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
ALTER TABLE `store_accounts` ADD `developer_id` text;