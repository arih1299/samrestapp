const express = require('express');
const axios = require('axios');
const path = require('path');
const fs = require('fs');

const app = express();
const config = JSON.parse(fs.readFileSync('./config.json', 'utf8'));

app.use(express.json());
app.use(express.static('public'));

const samClient = axios.create({
  baseURL: config.samServer.baseUrl,
  headers: config.auth.bearerToken
    ? { Authorization: `Bearer ${config.auth.bearerToken}` }
    : {}
});

async function pollTask(taskId) {
  const maxAttempts = config.chatbot.maxPollAttempts;
  const pollInterval = config.chatbot.pollIntervalMs;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await samClient.get(`/api/${config.samServer.apiVersion}/tasks/${taskId}`);

      // 200 OK - task completed
      if (response.status === 200) {
        return response.data;
      }

      // 202 Accepted - task still in progress, keep polling
      if (response.status === 202) {
        await new Promise(resolve => setTimeout(resolve, pollInterval));
        continue;
      }

      throw new Error(`Unexpected status code: ${response.status}`);
    } catch (error) {
      if (attempt === maxAttempts - 1) throw error;
      await new Promise(resolve => setTimeout(resolve, pollInterval));
    }
  }

  throw new Error(`Task ${taskId} did not complete within ${maxAttempts * pollInterval}ms`);
}

app.post('/api/chat', async (req, res) => {
  const { message } = req.body;

  if (!message || !message.trim()) {
    return res.status(400).json({ error: 'Message is required' });
  }

  try {
    // Create task with agent
    const formData = new FormData();
    formData.append('agent_name', config.chatbot.agentName);
    formData.append('prompt', message);

    const taskResponse = await samClient.post(
      `/api/${config.samServer.apiVersion}/tasks`,
      formData,
      {
        headers: formData.getHeaders?.() || {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      }
    );

    const taskId = taskResponse.data.taskId;

    // Poll for completion
    const completedTask = await pollTask(taskId);

    // contextId is in the completed task response, not the initial response
    const contextId = completedTask.contextId;

    // Extract agent response from the completed task
    let result = null;

    if (completedTask.status?.message?.parts && completedTask.status.message.parts.length > 0) {
      const textParts = completedTask.status.message.parts
        .filter(part => part.kind === 'text' || part.type === 'text')
        .map(part => part.text);
      if (textParts.length > 0) {
        result = textParts.join('\n');
      }
    }

    if (!result && completedTask.result) {
      result = completedTask.result;
    }

    if (!result && completedTask.message?.parts) {
      const textParts = completedTask.message.parts
        .filter(part => part.kind === 'text' || part.type === 'text')
        .map(part => part.text);
      if (textParts.length > 0) {
        result = textParts.join('\n');
      }
    }

    if (!result && completedTask.output) {
      result = completedTask.output;
    }

    // Build a map of filename -> latest version from metadata
    const latestVersions = {};
    if (completedTask.metadata?.produced_artifacts) {
      for (const artifact of completedTask.metadata.produced_artifacts) {
        if (!latestVersions[artifact.filename] || artifact.version > latestVersions[artifact.filename]) {
          latestVersions[artifact.filename] = artifact.version;
        }
      }
    }

    // Extract artifacts from the completed task response, keeping only latest versions
    let artifacts = [];
    const seenFilenames = new Set();
    if (completedTask.artifacts && Array.isArray(completedTask.artifacts)) {
      for (let i = 0; i < completedTask.artifacts.length; i++) {
        const artifact = completedTask.artifacts[i];
        // Get version from metadata for this artifact index
        const version = completedTask.metadata?.produced_artifacts?.[i]?.version;
        const filename = artifact.name;

        // Only include if this is the latest version and we haven't seen this filename yet
        if (!seenFilenames.has(filename) && version === latestVersions[filename]) {
          if (artifact.parts && Array.isArray(artifact.parts)) {
            for (const part of artifact.parts) {
              if (part.kind === 'file' && part.file) {
                const file = part.file;
                artifacts.push({
                  filename: file.name || artifact.name,
                  version: version,
                  contentType: file.mimeType || 'application/octet-stream',
                  data: file.bytes,
                  size: file.bytes.length
                });
                seenFilenames.add(filename);
              }
            }
          }
        }
      }
    }

    // If no text response but artifacts exist, indicate that
    const finalResult = result || (artifacts.length > 0 ? 'Files generated.' : 'No response received');

    res.json({
      taskId,
      contextId,
      status: completedTask.status,
      result: finalResult,
      artifacts
    });
  } catch (error) {
    console.error('Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

const PORT = config.server.port;
const HOST = config.server.host;

app.listen(PORT, HOST, () => {
  console.log(`SAM Chatbot server running at http://${HOST}:${PORT}`);
  console.log(`SAM REST Gateway: ${config.samServer.baseUrl}`);
});
