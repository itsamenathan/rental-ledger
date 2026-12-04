ALTER TABLE `properties` ADD `worksheet_details` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `tax_years` ADD `escrow_property_tax_cents` integer;--> statement-breakpoint
ALTER TABLE `tax_years` ADD `escrow_insurance_cents` integer;