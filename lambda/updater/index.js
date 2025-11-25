"use strict";

const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  UpdateCommand,
} = require("@aws-sdk/lib-dynamodb");
const { EventBridgeClient, PutEventsCommand } = require("@aws-sdk/client-eventbridge");
const { unmarshall } = require("@aws-sdk/util-dynamodb");

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const eventBridge = new EventBridgeClient({});
const LEADERBOARD_TABLE = process.env.LEADERBOARD_TABLE;
const APPSYNC_API_URL = process.env.APPSYNC_API_URL;
const APPSYNC_API_KEY = process.env.APPSYNC_API_KEY;
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME || "";

exports.handler = async (event) => {
  if (!LEADERBOARD_TABLE) {
    throw new Error("LEADERBOARD_TABLE env variable missing.");
  }

  const updates = [];
  for (const record of event.Records || []) {
    if (record.eventName !== "INSERT" || !record.dynamodb?.NewImage) {
      continue;
    }

    const payload = unmarshall(record.dynamodb.NewImage);
    const fixitId = payload.fixitId;
    const user = payload.user || "unknown";
    const points = Number(payload.points || 0);
    const timestamp = payload.timestamp || Date.now();

    if (!fixitId) {
      console.warn("Skipping record without fixitId", payload);
      continue;
    }

    const updated = await dynamo.send(
      new UpdateCommand({
        TableName: LEADERBOARD_TABLE,
        Key: { fixitId, user },
        UpdateExpression:
          "ADD points :points, bugsClosed :bugs SET lastEventTimestamp = :ts",
        ExpressionAttributeValues: {
          ":points": points,
          ":bugs": 1,
          ":ts": timestamp,
        },
        ReturnValues: "ALL_NEW",
      })
    );

    const enriched = {
      ...updated.Attributes,
      severity: payload.severity || null,
      labels: payload.labels || [],
      storyPoints: payload.storyPoints || 0,
      deltaPoints: points,
    };

    updates.push(enriched);

    await publishRealtime(enriched);
    await emitLeaderboardEvent(enriched);
  }

  return { processed: updates.length };
};

async function publishRealtime(entry) {
  if (!APPSYNC_API_URL || !APPSYNC_API_KEY) {
    return;
  }

  const mutation = /* GraphQL */ `
    mutation PublishLeaderboard(
      $fixitId: ID!
      $user: String!
      $points: Int!
      $bugsClosed: Int!
      $lastEventTimestamp: AWSDateTime!
    ) {
      publishLeaderboardUpdate(
        fixitId: $fixitId
        user: $user
        points: $points
        bugsClosed: $bugsClosed
        lastEventTimestamp: $lastEventTimestamp
      ) {
        fixitId
        user
        points
        bugsClosed
        lastEventTimestamp
      }
    }
  `;

  const body = {
    query: mutation,
    variables: {
      fixitId: entry.fixitId,
      user: entry.user,
      points: entry.points,
      bugsClosed: entry.bugsClosed,
      lastEventTimestamp: new Date(entry.lastEventTimestamp).toISOString(),
    },
  };

  const res = await fetch(APPSYNC_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": APPSYNC_API_KEY,
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    console.error("Failed to publish realtime update", text);
  }
}

async function emitLeaderboardEvent(entry) {
  if (!EVENT_BUS_NAME) {
    return;
  }

  try {
    await eventBridge.send(
      new PutEventsCommand({
        Entries: [
          {
            EventBusName: EVENT_BUS_NAME,
            Source: "fixits.leaderboard",
            DetailType: "LeaderboardUpdate",
            Detail: JSON.stringify({
              fixitId: entry.fixitId,
              user: entry.user,
              points: entry.points,
              deltaPoints: entry.deltaPoints,
              severity: entry.severity,
              labels: entry.labels,
              storyPoints: entry.storyPoints,
              lastEventTimestamp: entry.lastEventTimestamp,
            }),
          },
        ],
      })
    );
  } catch (error) {
    console.error("Failed to emit EventBridge notification", error);
  }
}
