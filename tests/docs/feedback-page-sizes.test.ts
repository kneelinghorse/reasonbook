// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Guards the feedback list page sizes advertised to callers.
// ABOUTME: Compares the shipped prose and tool limit descriptions with the runtime defaults.
import * as fs from 'fs';
import * as path from 'path';
import {
  FLEET_FEEDBACK_PAGE_SIZE,
  FLEET_RESOLVED_FEEDBACK_PAGE_SIZE,
} from '../../src/tools/rbook/feedback-fleet';
import {
  FEEDBACK_PAGE_SIZE,
  FEEDBACK_RESOLVED_PAGE_SIZE,
  rbookFeedbackSchema,
  rbookFeedbackToolDefinition,
} from '../../src/tools/rbook/rbook-feedback';

it('advertises the local and fleet feedback page sizes the list actually uses', () => {
  const readProse = (file: string): string =>
    fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8').replace(/\s+/g, ' ');

  expect(readProse('plugins/reasonbook/skills/feedback/SKILL.md')).toContain(
    `${FEEDBACK_PAGE_SIZE} local entries (${FEEDBACK_RESOLVED_PAGE_SIZE} at status resolved) or ` +
      `${FLEET_FEEDBACK_PAGE_SIZE} across projects (${FLEET_RESOLVED_FEEDBACK_PAGE_SIZE} at status resolved)`
  );
  expect(readProse('docs/getting-started.md')).toContain(
    `(${FLEET_FEEDBACK_PAGE_SIZE} a page by default, ${FLEET_RESOLVED_FEEDBACK_PAGE_SIZE} at status resolved; 200 maximum)`
  );

  const limitDescription =
    `Max entries per page on list (default ${FEEDBACK_PAGE_SIZE}, or ${FEEDBACK_RESOLVED_PAGE_SIZE} at status resolved; ` +
    `with acrossProjects ${FLEET_FEEDBACK_PAGE_SIZE}, or ${FLEET_RESOLVED_FEEDBACK_PAGE_SIZE} at status resolved; max 200)`;
  expect(rbookFeedbackSchema.shape.limit.description).toBe(limitDescription);
  expect(rbookFeedbackToolDefinition.inputSchema.properties.limit.description).toBe(
    limitDescription
  );
});
