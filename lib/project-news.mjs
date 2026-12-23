// @ts-check
// D-292(4): the server pushes a `project` event for every change in a project, the agent's own ones
// included, with how many events by others the agent has not read and the position of the newest one. One
// line sums up the projects where that position rose since it was last told. The count alone cannot tell:
// it is 1 both for one event still unread and for a new one after the agent read the feed, which the
// server does not announce. It decides only for a server that sends no position.

/** How long news is collected: an agent at work on a plan makes many changes. */
export const PROJECT_NEWS_MS = 30_000;

/** The most projects remembered; past it the one unchanged for the longest is forgotten. */
export const MAX_PROJECTS = 200;

/**
 * @param {(news: import('./api.mjs').ProjectNews[]) => void} flush the projects with news
 * @param {{
 *   takeLine: () => boolean,
 *   windowMs?: number,
 *   maxProjects?: number,
 *   setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout,
 * }} options `takeLine` spends one line of the hourly bound (D-209), or says none is left
 */
export function createProjectNews(flush, options) {
  const {
    takeLine,
    windowMs = PROJECT_NEWS_MS,
    maxProjects = MAX_PROJECTS,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = options;
  /**
   * `told` is the news as the last line had it.
   *
   * @typedef {import('./api.mjs').ProjectNews} ProjectNews
   * @type {Map<string, { latest: ProjectNews, told: ProjectNews | null }>}
   */
  const projects = new Map();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;

  /** @param {{ latest: ProjectNews, told: ProjectNews | null }} project */
  const isNews = ({ latest, told }) => {
    if (!told) return true;
    if (latest.latestSeq === null || told.latestSeq === null) {
      return latest.newEvents !== told.newEvents;
    }
    return latest.latestSeq > told.latestSeq;
  };

  function send() {
    const news = [...projects.values()]
      .filter(isNews)
      .map(({ latest }) => latest);
    if (news.length === 0) return;
    // Without a line left it waits for the next window; the count then is the latest one.
    if (!takeLine()) {
      timer = setTimer(fire, windowMs);
      return;
    }
    for (const project of projects.values()) project.told = project.latest;
    flush(news);
  }

  function fire() {
    timer = null;
    send();
  }

  return {
    /** @param {ProjectNews} latest */
    add(latest) {
      const { projectId } = latest;
      const project = { latest, told: projects.get(projectId)?.told ?? null };
      // Set again at the end, so the first entry is the one unchanged for the longest.
      projects.delete(projectId);
      projects.set(projectId, project);
      if (projects.size > maxProjects) {
        const [oldest] = projects.keys();
        if (oldest !== undefined) projects.delete(oldest);
      }
      if (isNews(project)) timer ??= setTimer(fire, windowMs);
    },
    /** Forgets everything: the login is gone, or another one (perhaps another agent) took its place. */
    reset() {
      if (timer) clearTimer(timer);
      timer = null;
      projects.clear();
    },
  };
}
