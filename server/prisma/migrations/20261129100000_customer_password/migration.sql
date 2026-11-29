-- AlterTable
ALTER TABLE `Customer` ADD COLUMN `passwordHash` VARCHAR(191) NULL,
    ADD COLUMN `passwordChangedAt` DATETIME(3) NULL;
