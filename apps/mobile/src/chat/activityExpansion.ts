export type ActivityExpansionState = {
  groupIDs: ReadonlySet<string>;
  activityIDs: ReadonlySet<string>;
};

export function emptyActivityExpansionState(): ActivityExpansionState {
  return { groupIDs: new Set(), activityIDs: new Set() };
}

export function setActivityExpanded(
  state: ActivityExpansionState,
  activityID: string,
  expanded: boolean,
): ActivityExpansionState {
  return {
    ...state,
    activityIDs: setMembership(state.activityIDs, activityID, expanded),
  };
}

export function setSingleActivityExpanded(
  state: ActivityExpansionState,
  groupID: string,
  activityID: string,
  live: boolean,
  expanded: boolean,
): ActivityExpansionState {
  return {
    groupIDs: live ? setMembership(state.groupIDs, groupID, expanded) : state.groupIDs,
    activityIDs: setMembership(state.activityIDs, activityID, expanded),
  };
}

export function setActivityGroupExpanded(
  state: ActivityExpansionState,
  groupID: string,
  currentActivityID: string,
  live: boolean,
  expanded: boolean,
): ActivityExpansionState {
  return {
    groupIDs: setMembership(state.groupIDs, groupID, expanded),
    activityIDs: expanded && live
      ? setMembership(state.activityIDs, currentActivityID, true)
      : state.activityIDs,
  };
}

function setMembership(current: ReadonlySet<string>, key: string, included: boolean) {
  if (current.has(key) === included) return current;
  const next = new Set(current);
  if (included) next.add(key);
  else next.delete(key);
  return next;
}
