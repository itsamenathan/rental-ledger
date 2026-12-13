CREATE TABLE `bill_amounts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`bill_id` integer NOT NULL,
	`month` text NOT NULL,
	`amount_cents` integer,
	`transaction_id` integer,
	FOREIGN KEY (`bill_id`) REFERENCES `bills`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `bill_amount_month` ON `bill_amounts` (`bill_id`,`month`);--> statement-breakpoint
CREATE INDEX `bill_amount_transaction` ON `bill_amounts` (`transaction_id`);--> statement-breakpoint
CREATE TABLE `bills` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`property_id` integer NOT NULL,
	`name` text NOT NULL,
	`covers` text DEFAULT '[]' NOT NULL,
	`position` integer NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `bill_name` ON `bills` (`property_id`,lower("name"));--> statement-breakpoint
CREATE TABLE `utilities` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`property_id` integer NOT NULL,
	`name` text NOT NULL,
	`unit` text NOT NULL,
	`position` integer NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`property_id`) REFERENCES `properties`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `utility_name` ON `utilities` (`property_id`,lower("name"));--> statement-breakpoint
CREATE TABLE `utility_readings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`utility_id` integer NOT NULL,
	`month` text NOT NULL,
	`usage` real NOT NULL,
	FOREIGN KEY (`utility_id`) REFERENCES `utilities`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `utility_reading_month` ON `utility_readings` (`utility_id`,`month`);--> statement-breakpoint
-- Convert what 0029/0030 stored. A meter with a unit becomes a utility; a meter without one (a plain or combined bill)
-- becomes a bill, with its covered meters mapped to the new utilities by name. A meter with a unit that has amounts
-- or links gets a bill of its own, so nothing typed is lost. Names are unique per property, so matching by name is safe.
INSERT INTO `utilities` (`property_id`, `name`, `unit`, `position`, `archived`)
SELECT `property_id`, `name`, `unit`, `position`, `archived` FROM `meters` WHERE `unit` <> '';--> statement-breakpoint
INSERT INTO `bills` (`property_id`, `name`, `covers`, `position`, `archived`)
SELECT m.`property_id`, m.`name`,
  (SELECT json_group_array(u.`id`) FROM json_each(m.`covers`) j
     JOIN `meters` om ON om.`id` = j.`value`
     JOIN `utilities` u ON u.`property_id` = om.`property_id` AND lower(u.`name`) = lower(om.`name`)),
  m.`position`, m.`archived`
FROM `meters` m WHERE m.`unit` = '';--> statement-breakpoint
INSERT INTO `bills` (`property_id`, `name`, `covers`, `position`, `archived`)
SELECT m.`property_id`, m.`name`, json_array(u.`id`), m.`position`, m.`archived`
FROM `meters` m
JOIN `utilities` u ON u.`property_id` = m.`property_id` AND lower(u.`name`) = lower(m.`name`)
WHERE m.`unit` <> '' AND EXISTS (
  SELECT 1 FROM `readings` r WHERE r.`meter_id` = m.`id` AND (r.`bill_cents` IS NOT NULL OR r.`transaction_id` IS NOT NULL)
);--> statement-breakpoint
INSERT INTO `utility_readings` (`utility_id`, `month`, `usage`)
SELECT u.`id`, r.`month`, r.`usage` FROM `readings` r
JOIN `meters` m ON m.`id` = r.`meter_id`
JOIN `utilities` u ON u.`property_id` = m.`property_id` AND lower(u.`name`) = lower(m.`name`)
WHERE m.`unit` <> '' AND r.`usage` IS NOT NULL;--> statement-breakpoint
INSERT INTO `bill_amounts` (`bill_id`, `month`, `amount_cents`, `transaction_id`)
SELECT b.`id`, r.`month`, r.`bill_cents`, r.`transaction_id` FROM `readings` r
JOIN `meters` m ON m.`id` = r.`meter_id`
JOIN `bills` b ON b.`property_id` = m.`property_id` AND lower(b.`name`) = lower(m.`name`)
WHERE r.`bill_cents` IS NOT NULL OR r.`transaction_id` IS NOT NULL;--> statement-breakpoint
DROP TABLE `meters`;--> statement-breakpoint
DROP TABLE `readings`;