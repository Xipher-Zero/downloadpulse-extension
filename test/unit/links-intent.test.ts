// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from "node:test";
import assert from "node:assert/strict";
import {parseLinksIntent} from "../../src/shared/server";

const CHOICES = [{scope: "item", label: "Current Video"}, {scope: "collection", label: "Playlist"}];
const valid = () => ({members: 3, links: [{index: 1, choices: CHOICES}], collections: [2],
  groupings: ["grouped", "individual"]});

test("a valid intent answer is read exactly: the asked positions and the playlists", () => {
  assert.deepEqual(parseLinksIntent(valid(), 3), {members: 3, scoped: [1], collections: [2]});
  // Nothing to ask is a valid answer too (sent at once), and an older answer may omit groupings.
  assert.deepEqual(parseLinksIntent({members: 2, links: [], collections: []}, 2), {members: 2, scoped: [], collections: []});
});

test("B01: an intent answer that is not exactly one is no answer -- never an empty question", () => {
  const broken: Array<[string, (body: ReturnType<typeof valid>) => unknown]> = [
    ["members other than the links sent", (body) => ({...body, members: 2})],
    ["members not a number", (body) => ({...body, members: "3"})],
    ["an asked position out of range", (body) => ({...body, links: [{index: 3, choices: CHOICES}]})],
    ["an asked position negative", (body) => ({...body, links: [{index: -1, choices: CHOICES}]})],
    ["an asked position not an integer", (body) => ({...body, links: [{index: 1.5, choices: CHOICES}]})],
    ["an asked position as text", (body) => ({...body, links: [{index: "1", choices: CHOICES}]})],
    ["a link asked twice", (body) => ({...body, links: [{index: 1, choices: CHOICES}, {index: 1, choices: CHOICES}]})],
    ["an ask that is not an object", (body) => ({...body, links: [1]})],
    ["an unknown scope", (body) => ({...body, links: [{index: 1, choices: [CHOICES[0], {scope: "channel"}]}]})],
    ["one scope only", (body) => ({...body, links: [{index: 1, choices: [CHOICES[0]]}]})],
    ["a scope twice", (body) => ({...body, links: [{index: 1, choices: [CHOICES[0], CHOICES[0]]}]})],
    ["a third choice", (body) => ({...body, links: [{index: 1, choices: [...CHOICES, {scope: "item"}]}]})],
    ["choices missing", (body) => ({...body, links: [{index: 1}]})],
    ["a choice that is not an object", (body) => ({...body, links: [{index: 1, choices: ["item", "collection"]}]})],
    ["a playlist position out of range", (body) => ({...body, collections: [5]})],
    ["a playlist position as text", (body) => ({...body, collections: ["2"]})],
    ["a playlist twice", (body) => ({...body, collections: [2, 2]})],
    ["collections missing", ({collections: _gone, ...body}) => body],
    ["links missing", ({links: _gone, ...body}) => body],
    ["an unknown grouping", (body) => ({...body, groupings: ["grouped", "separately"]})],
    ["groupings not a list", (body) => ({...body, groupings: "grouped"})],
    ["a list, not an object", () => [valid()]],
    ["nothing", () => null],
  ];
  for (const [what, change] of broken) assert.equal(parseLinksIntent(change(valid()), 3), null, what);
});
