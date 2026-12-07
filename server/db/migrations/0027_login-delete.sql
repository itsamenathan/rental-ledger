DROP INDEX `users_email_unique`;--> statement-breakpoint
ALTER TABLE `users` ADD `deleted_at` text;--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (lower("email")) WHERE "users"."deleted_at" IS NULL;