const pathKey = (value) => typeof value === "string"
  ? value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase() : "";

// A restart restores unsent text only. File handles, permissions and tool choices
// must be selected again, and no model request is issued without a new submit.
export function recoverQueuedDraft(task) {
  if (typeof task.queuedDraft !== 'string') return false;
  task.draftText = [task.queuedDraft, task.draftText].filter(Boolean).join('\n');
  task.status = 'idle';
  delete task.queuedDraft;
  return true;
}

export function recordQueueTransition(task, queued, turn) {
  if (!task) return false;
  if (queued && turn?.draft) {
    task.queuedDraft = turn.draft.text;
    return true;
  }
  if (!queued && Object.hasOwn(task, 'queuedDraft')) {
    delete task.queuedDraft;
    return true;
  }
  return false;
}

// Never replace live task objects. An in-flight open, rename, prompt or deletion
// may have mutated them since the main process started scanning the session tree.
export function beginRecovery(tasks, projects) {
  const excludedIds = new Set();
  const excludedSessions = new Set();
  const excludedProjects = new Set(projects.map((project) => project.id));
  const excludedPaths = new Set(projects.map((project) => pathKey(project.path)));
  function exclude(task) {
    excludedIds.add(task.id);
    if (task.sessionFile) excludedSessions.add(pathKey(task.sessionFile));
  }
  tasks.forEach(exclude);
  function excludeProject(project) {
    excludedProjects.add(project.id);
    excludedPaths.add(pathKey(project.path));
  }
  function apply(index, liveTasks, liveProjects) {
    let changed = false;
    const byPath = new Map(liveProjects.map((project) => [pathKey(project.path), project]));
    const projectsById = new Map(liveProjects.map((project) => [project.id, project]));
    const recoveredProjects = new Map(index.projects.map((project) => [project.id, project]));
    const bySession = new Map(liveTasks.map((task) => [pathKey(task.sessionFile), task]));
    const usedIds = new Set(liveTasks.map((task) => task.id));
    const seenIds = new Set();
    const duplicates = new Set();
    const deletingProjects = new Set();
    for (const task of liveTasks) {
      if (task.deletingAt && task.projectId) deletingProjects.add(task.projectId);
      if (seenIds.has(task.id)) duplicates.add(task);
      seenIds.add(task.id);
    }
    for (const recovered of index.tasks) {
      const key = pathKey(recovered.sessionFile);
      if (!key || recovered.deletingAt || usedIds.has(recovered.id) || excludedIds.has(recovered.id)) continue;
      const existing = bySession.get(key);
      if (existing) {
        if (duplicates.has(existing) && !existing.deletingAt && existing.status !== "running") {
          existing.id = recovered.id;
          usedIds.add(recovered.id);
          changed = true;
        }
        continue;
      }
      if (excludedSessions.has(key)) continue;
      const source = recoveredProjects.get(recovered.projectId);
      let project = projectsById.get(recovered.projectId);
      if (source) {
        const path = pathKey(source.path);
        if (!project && (excludedProjects.has(source.id) || excludedPaths.has(path))) continue;
        if (project && pathKey(project.path) !== path) continue;
        project ??= byPath.get(path);
        if (!project) {
          project = { ...source };
          liveProjects.push(project);
          projectsById.set(project.id, project);
          byPath.set(path, project);
        }
      } else if (recovered.projectId && !project) continue;
      if (project && deletingProjects.has(project.id)) continue;
      const entry = { ...recovered, projectId: project?.id ?? null, status: "idle" };
      liveTasks.push(entry);
      usedIds.add(entry.id);
      bySession.set(key, entry);
      changed = true;
    }
    return changed;
  }
  return { exclude, excludeProject, apply };
}

export function clearTaskResources(id, stores, errors) {
  for (const store of stores) store.delete(id);
  for (const key of errors.keys()) {
    if (key.startsWith(`${id}::`)) errors.delete(key);
  }
}
