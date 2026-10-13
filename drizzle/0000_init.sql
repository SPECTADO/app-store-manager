CREATE TABLE `audit_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer NOT NULL,
	`finished_at` integer,
	`user_id` text,
	`user_email` text NOT NULL,
	`action` text NOT NULL,
	`store` text,
	`product_id` text,
	`store_app_id` text,
	`store_account_id` text,
	`target` text NOT NULL,
	`params` text NOT NULL,
	`outcome` text NOT NULL,
	`error_kind` text,
	`error_code` text,
	`error_message` text,
	`progress` text,
	`duration_ms` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`store_app_id`) REFERENCES `store_apps`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`store_account_id`) REFERENCES `store_accounts`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `audit_at_idx` ON `audit_log` (`at`);--> statement-breakpoint
CREATE INDEX `audit_product_at_idx` ON `audit_log` (`product_id`,`at`);--> statement-breakpoint
CREATE INDEX `audit_user_at_idx` ON `audit_log` (`user_id`,`at`);--> statement-breakpoint
CREATE INDEX `audit_action_idx` ON `audit_log` (`action`);--> statement-breakpoint
CREATE INDEX `audit_outcome_idx` ON `audit_log` (`outcome`);--> statement-breakpoint
CREATE TABLE `invites` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`created_by_id` text,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `invites_user_idx` ON `invites` (`user_id`);--> statement-breakpoint
CREATE TABLE `products` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `products_name_uq` ON `products` (`name`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`absolute_expires_at` integer NOT NULL,
	`mfa_verified_at` integer,
	`ip` text,
	`user_agent` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `sessions_user_idx` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE INDEX `sessions_expires_idx` ON `sessions` (`expires_at`);--> statement-breakpoint
CREATE TABLE `snapshots` (
	`store_app_id` text PRIMARY KEY NOT NULL,
	`schema_version` integer NOT NULL,
	`status` text NOT NULL,
	`data_fetched_at` integer,
	`attempted_at` integer NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`error` text,
	`data` text,
	`attention` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`store_app_id`) REFERENCES `store_apps`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `store_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`store` text NOT NULL,
	`label` text NOT NULL,
	`key_identity` text NOT NULL,
	`issuer_id` text,
	`secret_enc` text NOT NULL,
	`secret_updated_at` integer NOT NULL,
	`health` text NOT NULL,
	`created_by_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`created_by_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `store_accounts_identity_uq` ON `store_accounts` (`store`,`key_identity`);--> statement-breakpoint
CREATE UNIQUE INDEX `store_accounts_label_uq` ON `store_accounts` (`label`);--> statement-breakpoint
CREATE TABLE `store_apps` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`store_account_id` text NOT NULL,
	`store` text NOT NULL,
	`store_ref` text NOT NULL,
	`bundle_id` text,
	`name` text NOT NULL,
	`managed_publishing` text DEFAULT 'unknown' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`store_account_id`) REFERENCES `store_accounts`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE UNIQUE INDEX `store_apps_product_store_uq` ON `store_apps` (`product_id`,`store`);--> statement-breakpoint
CREATE UNIQUE INDEX `store_apps_account_ref_uq` ON `store_apps` (`store_account_id`,`store_ref`);--> statement-breakpoint
CREATE INDEX `store_apps_account_idx` ON `store_apps` (`store_account_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text NOT NULL,
	`name` text DEFAULT '' NOT NULL,
	`role` text NOT NULL,
	`status` text DEFAULT 'invited' NOT NULL,
	`password_hash` text,
	`password_changed_at` integer,
	`totp_secret_enc` text,
	`last_login_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_uq` ON `users` (`email`);