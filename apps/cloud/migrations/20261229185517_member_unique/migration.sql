-- Better Auth generates `auth-schema.ts` and has no way to declare this index, so it lives here alone.
-- A server that still runs must not add another duplicate before the index is there.
LOCK TABLE "member" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
-- Of someone who joined an org twice, the row with the highest role stays, and of equal ones the oldest.
DELETE FROM "member" WHERE "id" IN (
	SELECT "id" FROM (
		SELECT "id", row_number() OVER (
			PARTITION BY "organization_id", "user_id"
			ORDER BY
				CASE
					WHEN 'owner' = ANY("roles") THEN 1
					WHEN 'admin' = ANY("roles") THEN 2
					WHEN 'member' = ANY("roles") THEN 3
					WHEN 'viewer' = ANY("roles") THEN 4
					ELSE 5
				END,
				"created_at",
				"id"
		) AS "place"
		FROM (SELECT *, regexp_split_to_array("role", '\s*,\s*') AS "roles" FROM "member") "held"
	) "ranked"
	WHERE "place" > 1
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "member_organization_user_uidx" ON "member" ("organization_id","user_id");
