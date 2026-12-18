ALTER TABLE `properties` ADD `loan_statement_date` text;--> statement-breakpoint
ALTER TABLE `properties` ADD `loan_balance_cents` integer;--> statement-breakpoint
ALTER TABLE `properties` ADD `loan_principal_cents` integer;--> statement-breakpoint
ALTER TABLE `properties` ADD `loan_interest_cents` integer;--> statement-breakpoint
ALTER TABLE `properties` ADD `loan_escrow_cents` integer;--> statement-breakpoint
ALTER TABLE `properties` ADD `loan_update_month` integer;--> statement-breakpoint
-- Keep each property's mortgage: the open loan (else the last one) as its latest statement shows it, or, with no
-- statement, its first payment worked out from the terms, as of the month before.
CREATE TABLE `_loan_carry` AS
SELECT p.`id` AS property_id, l.*, s.`date` AS s_date, s.`balance_cents` AS s_balance, s.`principal_cents` AS s_principal,
	s.`interest_cents` AS s_interest, s.`escrow_cents` AS s_escrow
FROM `properties` p
JOIN `loans` l ON l.`id` = (SELECT `id` FROM `loans` WHERE `property_id` = p.`id` ORDER BY `closed`, `id` DESC LIMIT 1)
LEFT JOIN `mortgage_statements` s ON s.`id` = (SELECT `id` FROM `mortgage_statements` WHERE `loan_id` = l.`id` ORDER BY `month` DESC LIMIT 1);--> statement-breakpoint
UPDATE `properties` SET
	`loan_statement_date` = (SELECT coalesce(c.s_date, date(c.`first_payment`, '-1 month')) FROM `_loan_carry` c WHERE c.property_id = `properties`.`id`),
	`loan_balance_cents` = (SELECT coalesce(c.s_balance, c.`original_cents`) FROM `_loan_carry` c WHERE c.property_id = `properties`.`id`),
	`loan_interest_cents` = (SELECT coalesce(c.s_interest, CAST(round(c.`original_cents` * c.`rate` / 1200) AS integer)) FROM `_loan_carry` c WHERE c.property_id = `properties`.`id`),
	`loan_principal_cents` = (SELECT coalesce(c.s_principal, c.`payment_cents` - CAST(round(c.`original_cents` * c.`rate` / 1200) AS integer)) FROM `_loan_carry` c WHERE c.property_id = `properties`.`id`),
	`loan_escrow_cents` = (SELECT coalesce(c.s_escrow, 0) FROM `_loan_carry` c WHERE c.property_id = `properties`.`id`)
WHERE `id` IN (SELECT property_id FROM `_loan_carry`);--> statement-breakpoint
DROP TABLE `_loan_carry`;--> statement-breakpoint
DROP TABLE `mortgage_statements`;--> statement-breakpoint
DROP TABLE `loans`;--> statement-breakpoint
ALTER TABLE `properties` DROP COLUMN `track_mortgage`;
