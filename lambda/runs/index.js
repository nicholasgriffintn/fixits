"use strict";

const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  ScanCommand,
  GetCommand,
  PutCommand,
  DeleteCommand,
} = require("@aws-sdk/lib-dynamodb");

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const RUNS_TABLE = process.env.RUNS_TABLE;
const RUNS_ADMIN_TOKEN = process.env.RUNS_ADMIN_TOKEN || "";

exports.handler = async (event) => {
  if (!RUNS_TABLE) {
    throw new Error("RUNS_TABLE env variable missing.");
  }

  const method = event?.requestContext?.http?.method || "GET";
  const fixitId = event?.pathParameters?.fixitId || null;

  try {
    if (method === "GET" && fixitId) {
      return response(200, await getRun(fixitId));
    }

    if (method === "GET") {
      return response(200, await listRuns());
    }

    requireAdmin(event);

    if (method === "DELETE" && fixitId) {
      await deleteRun(fixitId);
      return response(204, {});
    }

    if (["POST", "PUT"].includes(method)) {
      const body = JSON.parse(event.body || "{}");
      if (!body.fixitId && !fixitId) {
        throw badRequest("Missing fixitId.");
      }
      const item = await upsertRun({ ...body, fixitId: body.fixitId || fixitId });
      return response(200, item);
    }

    return response(405, { error: "Method not allowed" });
  } catch (error) {
    const status = error.statusCode || 500;
    const message = error.message || "Internal error";
    if (status >= 500) {
      console.error("Runs admin failure", error);
    }
    return response(status, { error: message });
  }
};

function requireAdmin(event) {
  if (!RUNS_ADMIN_TOKEN) {
    return;
  }

  const token =
    event?.headers?.["x-fixit-admin-token"] ||
    event?.headers?.["X-Fixit-Admin-Token"] ||
    event?.headers?.Authorization ||
    "";
  if (token !== RUNS_ADMIN_TOKEN) {
    const error = new Error("Unauthorized");
    error.statusCode = 401;
    throw error;
  }
}

async function listRuns() {
  const result = await dynamo.send(
    new ScanCommand({
      TableName: RUNS_TABLE,
    })
  );

  const runs = (result.Items || []).sort(
    (a, b) => Number(b.startDate || 0) - Number(a.startDate || 0)
  );
  return { runs };
}

async function getRun(fixitId) {
  const result = await dynamo.send(
    new GetCommand({
      TableName: RUNS_TABLE,
      Key: { fixitId },
    })
  );

  if (!result.Item) {
    const error = new Error("Run not found.");
    error.statusCode = 404;
    throw error;
  }

  return result.Item;
}

async function upsertRun(body) {
  const now = new Date().toISOString();
  const item = {
    fixitId: body.fixitId,
    name: body.name || body.fixitId,
    startDate: body.startDate || now,
    endDate: body.endDate || null,
    theme: body.theme || null,
    owner: body.owner || null,
    notes: body.notes || null,
    lastUpdatedAt: now,
  };

  await dynamo.send(
    new PutCommand({
      TableName: RUNS_TABLE,
      Item: item,
    })
  );

  return item;
}

async function deleteRun(fixitId) {
  await dynamo.send(
    new DeleteCommand({
      TableName: RUNS_TABLE,
      Key: { fixitId },
    })
  );
}

function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
    body: statusCode === 204 ? "" : JSON.stringify(body),
  };
}

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}
