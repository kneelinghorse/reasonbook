// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks the shipped guidance for recording decisions that build on earlier decisions.
// ABOUTME: Keeps the narrative examples and long-form tool descriptions aligned.
import * as fs from 'fs';
import * as path from 'path';
import {
  rbookDecisionsSchema,
  rbookDecisionsToolDefinition,
} from '../../src/tools/rbook/rbook-decisions';
import {
  rbookSessionSchema,
  rbookSessionToolDefinition,
} from '../../src/tools/rbook/rbook-session';
import { rbookSessionCaptureSchema } from '../../src/tools/rbook/rbook-session-capture';

const root = path.resolve(__dirname, '../..');

it.each([
  'plugins/reasonbook/skills/record-decision/SKILL.md',
  'docs/method.md',
  'rbook-seed/tiers/build.md',
])('%s teaches how to build on a decision while keeping it in effect', (file) => {
  const guide = fs.readFileSync(path.join(root, file), 'utf8');
  expect(guide).toContain('evidence=[{type: "decision", id: "123"}]');
  expect(guide).toContain('The earlier decision keeps its status.');
  expect(guide).toMatch(/To correct a decision,[\s\S]{0,65}`supersedes=/);
});

it.each([
  ['decision validator', rbookDecisionsSchema.shape.evidence.description],
  ['decision definition', rbookDecisionsToolDefinition.inputSchema.properties.evidence.description],
  ['session validator', rbookSessionSchema.shape.evidence.description],
  ['session definition', rbookSessionToolDefinition.inputSchema.properties.evidence.description],
  ['capture validator', rbookSessionCaptureSchema.shape.evidence.description],
])('the %s describes both local decision links and research citations', (_surface, description) => {
  expect(description).toContain(
    'Use {type:"decision", id:"123"} to build on decision 123 in the same project.'
  );
  expect(description).toContain('TraceLab references cite research.');
});
