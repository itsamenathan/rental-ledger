ALTER TABLE `transactions` ADD `possible_depreciation` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `transactions` ADD `depreciation_note` text DEFAULT '' NOT NULL;