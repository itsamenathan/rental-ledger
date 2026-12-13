CREATE TABLE `loans` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`property_id` integer NOT NULL,
	`nickname` text NOT NULL,
	`lender` text,
	`original_cents` integer NOT NULL,
	`rate` real NOT NULL,
	`term_months` integer NOT NULL,
	`first_payment` text NOT NULL,
	`payment_cents` integer NOT NULL,
	`closed` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mortgage_statements` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`loan_id` integer NOT NULL,
	`month` text NOT NULL,
	`date` text NOT NULL,
	`total_cents` integer NOT NULL,
	`principal_cents` integer NOT NULL,
	`interest_cents` integer NOT NULL,
	`escrow_cents` integer,
	`balance_cents` integer NOT NULL,
	`escrow_balance_cents` integer,
	`rate` real,
	`extra_cents` integer,
	`fees_cents` integer,
	`transaction_id` integer,
	FOREIGN KEY (`loan_id`) REFERENCES `loans`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `loan_month` ON `mortgage_statements` (`loan_id`,`month`);--> statement-breakpoint
CREATE UNIQUE INDEX `mortgage_payment` ON `mortgage_statements` (`transaction_id`);--> statement-breakpoint
ALTER TABLE `properties` ADD `track_mortgage` integer DEFAULT false NOT NULL;