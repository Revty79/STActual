import crypto from "crypto";
import bcrypt from "bcryptjs";
import { Prisma } from "@prisma/client";
import { PrismaClient } from "@prisma/client";

const SOURCE_DATABASE_URL =
  process.env.SOURCE_DATABASE_URL ?? process.env.SOURCE_DB_URL ?? "";
const TARGET_DATABASE_URL =
  process.env.TARGET_DATABASE_URL ?? process.env.TARGET_DB_URL ?? process.env.DATABASE_URL ?? "";

if (!SOURCE_DATABASE_URL) {
  console.error("Missing SOURCE_DATABASE_URL (or SOURCE_DB_URL).");
  process.exit(1);
}

if (!TARGET_DATABASE_URL) {
  console.error(
    "Missing TARGET_DATABASE_URL (or TARGET_DB_URL, or DATABASE_URL)."
  );
  process.exit(1);
}

const source = new PrismaClient({
  datasources: { db: { url: SOURCE_DATABASE_URL } },
});
const target = new PrismaClient({
  datasources: { db: { url: TARGET_DATABASE_URL } },
});

function normalizeStringOrNull(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeName(value) {
  const v = normalizeStringOrNull(value);
  return v ?? "Unnamed Race";
}

function asJsonOrNull(value) {
  if (value === null || value === undefined) return Prisma.JsonNull;
  return value;
}

async function ensureFallbackUserId() {
  const existing = await target.user.findFirst({
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  if (existing) return existing.id;

  const id = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(crypto.randomUUID(), 10);
  await target.user.create({
    data: {
      id,
      username: "import_bot",
      email: "import-bot@local.invalid",
      roleId: "free_user",
      passwordHash,
    },
  });
  return id;
}

async function loadSourceRaces() {
  return source.$queryRawUnsafe(`
    SELECT
      id,
      created_by,
      name,
      tagline,
      definition,
      attributes,
      bonus_skills,
      special_abilities,
      is_free,
      is_published,
      created_at,
      updated_at,
      parent_race_id
    FROM races
    ORDER BY created_at ASC, name ASC
  `);
}

async function loadSourceUsers() {
  return source.$queryRawUnsafe(`
    SELECT
      id,
      username,
      email,
      password_hash,
      created_at,
      updated_at
    FROM users
  `);
}

async function main() {
  const [sourceRaces, sourceUsers, existingTargetUsers, existingTargetRaces] =
    await Promise.all([
      loadSourceRaces(),
      loadSourceUsers(),
      target.user.findMany({
        select: { id: true, email: true },
      }),
      target.race.findMany({
        select: { id: true },
      }),
    ]);

  const fallbackUserId = await ensureFallbackUserId();
  const sourceUserById = new Map(sourceUsers.map((user) => [user.id, user]));
  const targetUserIdById = new Map(existingTargetUsers.map((u) => [u.id, u.id]));
  const targetUserIdByEmail = new Map(
    existingTargetUsers
      .filter((u) => typeof u.email === "string")
      .map((u) => [u.email.toLowerCase(), u.id])
  );
  const targetRaceIds = new Set(existingTargetRaces.map((r) => r.id));
  const creatorMap = new Map();
  const warnings = [];

  const sourceCreatorIds = Array.from(
    new Set(
      sourceRaces
        .map((race) => normalizeStringOrNull(race.created_by))
        .filter((id) => Boolean(id))
    )
  );

  for (const sourceCreatorId of sourceCreatorIds) {
    if (!sourceCreatorId) continue;

    const existingById = targetUserIdById.get(sourceCreatorId);
    if (existingById) {
      creatorMap.set(sourceCreatorId, existingById);
      continue;
    }

    const sourceUser = sourceUserById.get(sourceCreatorId);
    if (!sourceUser) {
      creatorMap.set(sourceCreatorId, fallbackUserId);
      warnings.push(
        `Creator ${sourceCreatorId} missing in source users; mapped to fallback ${fallbackUserId}.`
      );
      continue;
    }

    const sourceEmail = normalizeStringOrNull(sourceUser.email);
    if (!sourceEmail) {
      creatorMap.set(sourceCreatorId, fallbackUserId);
      warnings.push(
        `Creator ${sourceCreatorId} has no email; mapped to fallback ${fallbackUserId}.`
      );
      continue;
    }

    const existingByEmail = targetUserIdByEmail.get(sourceEmail.toLowerCase());
    if (existingByEmail) {
      creatorMap.set(sourceCreatorId, existingByEmail);
      continue;
    }

    const created = await target.user.create({
      data: {
        id: sourceCreatorId,
        email: sourceEmail,
        username: normalizeStringOrNull(sourceUser.username),
        roleId: "free_user",
        passwordHash:
          normalizeStringOrNull(sourceUser.password_hash) ??
          (await bcrypt.hash(crypto.randomUUID(), 10)),
        createdAt: sourceUser.created_at
          ? new Date(sourceUser.created_at)
          : new Date(),
        updatedAt: sourceUser.updated_at
          ? new Date(sourceUser.updated_at)
          : new Date(),
      },
      select: { id: true, email: true },
    });

    creatorMap.set(sourceCreatorId, created.id);
    targetUserIdById.set(created.id, created.id);
    targetUserIdByEmail.set(created.email.toLowerCase(), created.id);
  }

  let createdRaces = 0;
  let updatedRaces = 0;
  const importedRaceIds = new Set();

  for (const sourceRace of sourceRaces) {
    const raceId = normalizeStringOrNull(sourceRace.id);
    if (!raceId) continue;
    importedRaceIds.add(raceId);

    const sourceCreatorId = normalizeStringOrNull(sourceRace.created_by);
    const createdById =
      (sourceCreatorId ? creatorMap.get(sourceCreatorId) : null) ?? fallbackUserId;

    const raceData = {
      createdById,
      name: normalizeName(sourceRace.name),
      tagline: normalizeStringOrNull(sourceRace.tagline),
      definition: asJsonOrNull(sourceRace.definition),
      attributes: asJsonOrNull(sourceRace.attributes),
      bonusSkills: asJsonOrNull(sourceRace.bonus_skills),
      specialAbilities: asJsonOrNull(sourceRace.special_abilities),
      isFree: Boolean(sourceRace.is_free),
      isPublished: Boolean(sourceRace.is_published),
      createdAt: sourceRace.created_at
        ? new Date(sourceRace.created_at)
        : new Date(),
      updatedAt: sourceRace.updated_at
        ? new Date(sourceRace.updated_at)
        : new Date(),
      parentRaceId: null,
      parent2RaceId: null,
    };

    if (targetRaceIds.has(raceId)) {
      updatedRaces += 1;
    } else {
      createdRaces += 1;
      targetRaceIds.add(raceId);
    }

    await target.race.upsert({
      where: { id: raceId },
      create: {
        id: raceId,
        ...raceData,
      },
      update: raceData,
    });
  }

  let parentLinksApplied = 0;
  let parentLinksSkipped = 0;
  for (const sourceRace of sourceRaces) {
    const raceId = normalizeStringOrNull(sourceRace.id);
    if (!raceId || !importedRaceIds.has(raceId)) continue;

    const parentId = normalizeStringOrNull(sourceRace.parent_race_id);
    const validParentId =
      parentId && parentId !== raceId && targetRaceIds.has(parentId)
        ? parentId
        : null;

    if (parentId && !validParentId) {
      parentLinksSkipped += 1;
    }
    if (validParentId) {
      parentLinksApplied += 1;
    }

    await target.race.update({
      where: { id: raceId },
      data: {
        parentRaceId: validParentId,
        parent2RaceId: null,
      },
    });
  }

  const finalTargetCount = await target.race.count();
  const createdUsersForImport = Array.from(creatorMap.values()).filter(
    (id) => !existingTargetUsers.some((u) => u.id === id)
  ).length;

  console.log(
    JSON.stringify(
      {
        ok: true,
        sourceRaceCount: sourceRaces.length,
        targetRaceCountAfter: finalTargetCount,
        createdRaces,
        updatedRaces,
        parentLinksApplied,
        parentLinksSkipped,
        mappedCreators: creatorMap.size,
        createdUsersForImport,
        warnings,
      },
      null,
      2
    )
  );
}

main()
  .catch((error) => {
    console.error("Race import failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.all([source.$disconnect(), target.$disconnect()]);
  });
