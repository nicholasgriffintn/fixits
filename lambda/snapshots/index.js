"use strict";

const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, ScanCommand } = require("@aws-sdk/lib-dynamodb");
const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});

const LEADERBOARD_TABLE = process.env.LEADERBOARD_TABLE;
const SNAPSHOT_BUCKET = process.env.SNAPSHOT_BUCKET;

exports.handler = async () => {
  if (!LEADERBOARD_TABLE || !SNAPSHOT_BUCKET) {
    throw new Error("Missing LEADERBOARD_TABLE or SNAPSHOT_BUCKET env vars.");
  }

  const snapshot = await buildSnapshot();
  const timestamp = new Date().toISOString();
  const key = `snapshots/${timestamp}/leaderboard.json`;

  await s3.send(
    new PutObjectCommand({
      Bucket: SNAPSHOT_BUCKET,
      Key: key,
      Body: JSON.stringify(snapshot, null, 2),
      ContentType: "application/json",
    })
  );

  return { key, itemCount: snapshot.totalEntries };
};

async function buildSnapshot() {
  const items = [];
  let lastEvaluatedKey;

  do {
    const params = {
      TableName: LEADERBOARD_TABLE,
    };
    if (lastEvaluatedKey) {
      params.ExclusiveStartKey = lastEvaluatedKey;
    }

    const result = await dynamo.send(new ScanCommand(params));
    items.push(...(result.Items || []));
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  const grouped = items.reduce((acc, entry) => {
    const list = acc.get(entry.fixitId) || [];
    list.push(entry);
    acc.set(entry.fixitId, list);
    return acc;
  }, new Map());

  const payload = [];
  for (const [fixitId, entries] of grouped.entries()) {
    payload.push({
      fixitId,
      generatedAt: new Date().toISOString(),
      entries: entries.sort((a, b) => Number(b.points || 0) - Number(a.points || 0)),
    });
  }

  return {
    totalEntries: items.length,
    fixits: payload,
  };
}
