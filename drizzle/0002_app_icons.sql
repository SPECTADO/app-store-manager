CREATE TABLE `app_icons` (
	`store_app_id` text PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`source_key` text,
	`content_type` text,
	`bytes` blob,
	`fetched_at` integer,
	`attempted_at` integer NOT NULL,
	FOREIGN KEY (`store_app_id`) REFERENCES `store_apps`(`id`) ON UPDATE no action ON DELETE cascade
);
