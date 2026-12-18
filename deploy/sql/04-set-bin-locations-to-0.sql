/*
  ApexWMS - set every batch's bin location to the placeholder bin "0".

  Why: the company does not number its racks yet, so the app hides bin locations
  (src/config/binLocations.ts, SHOW_BIN_LOCATIONS = false) and stores all stock in
  bin "0". This script moves the stock that is already in the database to bin "0".

  Bin "0" (zone DRY) is created by the service itself when it starts with bin
  locations hidden, so this script does not create it.

  Before you run it:
    1. Take a backup: run 02-backup-database.sql.
    2. STOP the service. The service keeps all data in memory and writes it back,
       so changes made while it runs would be overwritten. In PowerShell (as admin):
           Stop-ScheduledTask -TaskName "ApexWMS Service"
  Then run this script in SSMS, and start the service again:
           Start-ScheduledTask -TaskName "ApexWMS Service"

  Safe to run more than once. The old bin of every batch is saved in
  dbo.Batches_BinLocationBackup, so it can be put back later (see the end of this file).
  Needs SQL Server 2016 or newer (JSON_MODIFY).
*/

USE ApexWMS;
GO

SET XACT_ABORT ON;
GO

-- 1. Table that keeps each batch's bin from before the change.
IF OBJECT_ID(N'dbo.Batches_BinLocationBackup', N'U') IS NULL
  CREATE TABLE dbo.Batches_BinLocationBackup (
    [BatchId]       NVARCHAR(100) NOT NULL PRIMARY KEY,
    [BatchNo]       NVARCHAR(100) NULL,
    [Sku]           NVARCHAR(100) NULL,
    [OldLocationId] NVARCHAR(100) NULL,
    [BackedUpAt]    DATETIME2     NOT NULL DEFAULT SYSUTCDATETIME()
  );
GO

BEGIN TRANSACTION;

  -- 2. Save the current bin of every batch not yet in bin "0" (first run only per batch).
  INSERT INTO dbo.Batches_BinLocationBackup ([BatchId], [BatchNo], [Sku], [OldLocationId])
  SELECT b.[Id], b.[BatchNo], b.[Sku], JSON_VALUE(b.[Data], '$.locationId')
  FROM dbo.Batches AS b
  WHERE ISJSON(b.[Data]) = 1
    AND ISNULL(JSON_VALUE(b.[Data], '$.locationId'), N'') <> N'0'
    AND NOT EXISTS (SELECT 1 FROM dbo.Batches_BinLocationBackup AS k WHERE k.[BatchId] = b.[Id]);

  PRINT CONCAT('Bins saved to backup table: ', @@ROWCOUNT);

  -- 3. Set the bin to "0". The app reads the JSON [Data] column, so both it and the
  --    readable [LocationId] column are changed.
  UPDATE dbo.Batches
  SET [Data]       = JSON_MODIFY([Data], '$.locationId', N'0'),
      [LocationId] = N'0',
      [UpdatedAt]  = SYSUTCDATETIME()
  WHERE ISJSON([Data]) = 1
    AND (ISNULL(JSON_VALUE([Data], '$.locationId'), N'') <> N'0' OR ISNULL([LocationId], N'') <> N'0');

  PRINT CONCAT('Batches moved to bin 0: ', @@ROWCOUNT);

COMMIT TRANSACTION;
GO

-- 4. Check: this should return no rows.
SELECT [Id], [BatchNo], [Sku], [LocationId], JSON_VALUE([Data], '$.locationId') AS DataLocationId
FROM dbo.Batches
WHERE ISNULL([LocationId], N'') <> N'0' OR ISNULL(JSON_VALUE([Data], '$.locationId'), N'') <> N'0';
GO

/*
  ---------------------------------------------------------------------------------
  LATER: put the old bins back (only if those bins still exist and the stock has not
  moved since). Stop the service first, then remove the comment marks and run:

  BEGIN TRANSACTION;
    UPDATE b
    SET [Data]       = JSON_MODIFY(b.[Data], '$.locationId', k.[OldLocationId]),
        [LocationId] = k.[OldLocationId],
        [UpdatedAt]  = SYSUTCDATETIME()
    FROM dbo.Batches AS b
    JOIN dbo.Batches_BinLocationBackup AS k ON k.[BatchId] = b.[Id]
    WHERE k.[OldLocationId] IS NOT NULL;
  COMMIT TRANSACTION;
  ---------------------------------------------------------------------------------
*/
