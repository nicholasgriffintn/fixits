"use strict";

const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
} = require("@aws-sdk/lib-dynamodb");

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const LEADERBOARD_TABLE = process.env.LEADERBOARD_TABLE;
const RUNS_TABLE = process.env.RUNS_TABLE;

exports.handler = async (event) => {
  try {
    if (!LEADERBOARD_TABLE) {
      throw new Error("LEADERBOARD_TABLE env variable missing.");
    }

    const fixitId =
      event?.pathParameters?.fixitId ||
      event?.queryStringParameters?.fixitId ||
      null;

    if (!fixitId) {
      const fixits = await listAvailableFixits();
      return response(200, fixits);
    }

    const limit =
      Number(event?.queryStringParameters?.limit) > 0
        ? Number(event.queryStringParameters.limit)
        : 100;

    const result = await dynamo.send(
      new QueryCommand({
        TableName: LEADERBOARD_TABLE,
        KeyConditionExpression: "fixitId = :fixitId",
        ExpressionAttributeValues: { ":fixitId": fixitId },
        Limit: limit,
      })
    );

    const entries = (result.Items || []).sort(
      (a, b) => Number(b.points || 0) - Number(a.points || 0)
    );

    return response(200, { fixitId, entries });
  } catch (error) {
    console.error("Leaderboard fetch failed", error);
    return response(500, { error: "Internal error" });
  }
};

function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
    body: JSON.stringify(body),
  };
}

async function listAvailableFixits() {
  const fixes = new Map();
  let lastEvaluatedKey;

  do {
    const params = {
      TableName: LEADERBOARD_TABLE,
      ProjectionExpression: "fixitId, lastEventTimestamp",
    };
    if (lastEvaluatedKey) {
      params.ExclusiveStartKey = lastEvaluatedKey;
    }

    const result = await dynamo.send(new ScanCommand(params));

    for (const item of result.Items || []) {
      if (!item.fixitId) {
        continue;
      }
      const existing = fixes.get(item.fixitId);
      const timestamp = Number(item.lastEventTimestamp || 0);
      if (!existing || timestamp > existing.lastEventTimestamp) {
        fixes.set(item.fixitId, {
          fixitId: item.fixitId,
          lastEventTimestamp: timestamp,
        });
      }
    }

    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  const sorted = Array.from(fixes.values()).sort(
    (a, b) => b.lastEventTimestamp - a.lastEventTimestamp
  );

  const runsMetadata = await fetchRunsMetadata(sorted.map((item) => item.fixitId));

  return {
    latestFixitId: sorted[0]?.fixitId || null,
    fixits: sorted.map((item) => ({
      id: item.fixitId,
      label: item.fixitId,
      lastEventTimestamp: item.lastEventTimestamp,
      run: runsMetadata.get(item.fixitId) || null,
    })),
  };
}

async function fetchRunsMetadata(fixitIds = []) {
  const map = new Map();
  if (!RUNS_TABLE || fixitIds.length === 0) {
    return map;
  }

  let lastEvaluatedKey;
  do {
    const params = {
      TableName: RUNS_TABLE,
    };
    if (lastEvaluatedKey) {
      params.ExclusiveStartKey = lastEvaluatedKey;
    }

    const result = await dynamo.send(new ScanCommand(params));
    for (const item of result.Items || []) {
      if (item.fixitId) {
        map.set(item.fixitId, item);
      }
    }

    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  return map;
}
