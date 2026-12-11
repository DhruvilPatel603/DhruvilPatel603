import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const dayMs = 86_400_000;
const colors = ['#00f0ff', '#8b5cf6', '#f43f8e', '#3b82f6', '#34d399'];
const number = new Intl.NumberFormat('en-US');
const monthDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function parseCalendar(html) {
  const counts = new Map();
  for (const [, id, count] of html.matchAll(/<tool-tip\b[^>]*\bfor="([^"]+)"[^>]*>\s*(No|[\d,]+)\s+contributions?\s+on\b/gi)) {
    counts.set(id, count.toLowerCase() === 'no' ? 0 : Number(count.replaceAll(',', '')));
  }

  const days = [];
  for (const [tag, date] of html.matchAll(/<td\b[^>]*\bdata-date="(\d{4}-\d{2}-\d{2})"[^>]*>/g)) {
    const id = /\bid="([^"]+)"/.exec(tag)?.[1];
    if (!counts.has(id)) throw new Error(`Missing GitHub contribution count for ${date}`);
    days.push({ date, count: counts.get(id) });
  }

  days.sort((a, b) => a.date.localeCompare(b.date));
  for (let i = 1; i < days.length; i++) {
    if (Date.parse(days[i].date) - Date.parse(days[i - 1].date) !== dayMs) {
      throw new Error(`GitHub contribution calendar has a gap or duplicate at ${days[i].date}`);
    }
  }
  return days;
}

export function streaks(days) {
  let longest = 0;
  let running = 0;
  let previous = 0;
  for (const { count } of days) {
    previous = running;
    running = count > 0 ? running + 1 : 0;
    longest = Math.max(longest, running);
  }
  return { current: running || previous, longest };
}

async function request(url, headers = {}) {
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${new URL(url).pathname}: GitHub returned HTTP ${response.status}`);
  return response;
}

async function collect(user, token) {
  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const json = async path => (await request(new URL(path, 'https://api.github.com/'), headers)).json();
  const search = async qualifier => {
    const result = await json(`search/issues?q=${encodeURIComponent(`author:${user} is:public ${qualifier}`)}&per_page=1`);
    if (result.incomplete_results || !Number.isInteger(result.total_count)) {
      throw new Error(`GitHub returned incomplete search results for ${qualifier}`);
    }
    return result.total_count;
  };

  const [profile, pullRequests, issues, calendarResponse] = await Promise.all([
    json(`users/${user}`), search('is:pr'), search('is:issue'),
    request(`https://github.com/users/${user}/contributions`),
  ]);

  const days = parseCalendar(await calendarResponse.text());
  if (days.length < 365) throw new Error(`Expected one year of GitHub contributions, received ${days.length} days`);

  const repos = [];
  for (let page = 1; ; page++) {
    const batch = await json(`users/${user}/repos?type=owner&per_page=100&page=${page}`);
    repos.push(...batch);
    if (batch.length < 100) break;
  }

  const totals = new Map();
  const sources = repos.filter(repo => !repo.fork);
  for (let i = 0; i < sources.length; i += 6) {
    const batch = await Promise.all(sources.slice(i, i + 6).map(repo => json(`repos/${repo.full_name}/languages`)));
    for (const languages of batch) {
      for (const [language, bytes] of Object.entries(languages)) {
        if (language !== 'Jupyter Notebook') totals.set(language, (totals.get(language) ?? 0) + bytes);
      }
    }
  }

  const languages = [...totals].sort(([left, a], [right, b]) => b - a || left.localeCompare(right));
  const stars = repos.reduce((sum, repo) => sum + repo.stargazers_count, 0);
  return { name: profile.name || user, pullRequests, issues, stars, repos: repos.length, days, languages };
}

function card(width, height, title, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title">
  <title id="title">${xml(title)}</title>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="#090d16" stroke="#1e293b"/>
  <g font-family="system-ui, sans-serif" font-size="14" fill="#e2e8f0">
${body}
  </g>
</svg>
`;
}

function statsCard({ name, stars, days, pullRequests, issues, repos }) {
  const title = `${name}'s GitHub Stats`;
  const total = days.reduce((sum, day) => sum + day.count, 0);
  const metrics = [
    ['★', 'Stars earned', stars], ['↗', 'Contributions in the past year', total],
    ['⑂', 'Public pull requests', pullRequests], ['⊙', 'Public issues', issues], ['□', 'Public repositories', repos],
  ];
  return card(480, 195, title, `    <text x="24" y="32" font-size="18" font-weight="700" fill="#00f0ff">${xml(title)}</text>
${metrics.map(([icon, label, value], i) => {
    const y = 62 + i * 25;
    return `    <text x="24" y="${y}" fill="#a78bfa" aria-hidden="true">${icon}</text>
    <text x="49" y="${y}">${label}</text><text x="456" y="${y}" text-anchor="end" font-weight="700">${number.format(value)}</text>`;
  }).join('\n')}`);
}

function streakCard(days) {
  const total = days.reduce((sum, day) => sum + day.count, 0);
  const { current, longest } = streaks(days);
  return card(495, 195, `Past-year contribution streaks: ${current} days current, ${longest} days longest`, `    <path d="M165 26v143m165-143v143" stroke="#1e293b"/>
    <circle cx="247.5" cy="75" r="41" fill="none" stroke="#00f0ff" stroke-width="5"/>
    <g text-anchor="middle">
      <g font-size="28" font-weight="700">
        <text x="82.5" y="84">${number.format(total)}</text>
        <text x="247.5" y="84" fill="#00f0ff">${number.format(current)}</text>
        <text x="412.5" y="84">${number.format(longest)}</text>
      </g>
      <text x="82.5" y="135" fill="#94a3b8">Total Contributions</text>
      <text x="247.5" y="135" font-weight="700" fill="#a78bfa">Current Streak</text>
      <text x="412.5" y="135" fill="#94a3b8">Longest Streak</text>
      <text x="82.5" y="158" fill="#94a3b8" font-size="12">Past year</text>
      <text x="247.5" y="158" fill="#94a3b8" font-size="12">Days</text>
      <text x="412.5" y="158" fill="#94a3b8" font-size="12">Days in past year</text>
    </g>`);
}

function languagesCard(languages) {
  const total = languages.reduce((sum, [, bytes]) => sum + bytes, 0);
  const rows = languages.slice(0, 5).map(([name, bytes], i) => {
    const y = 59 + i * 17;
    const percentage = bytes * 100 / total;
    return `    <circle cx="25" cy="${y - 4}" r="3.5" fill="${colors[i]}"/>
    <text x="37" y="${y}">${xml(name)}</text><text x="306" y="${y}" text-anchor="end">${percentage.toFixed(1)}%</text>`;
  });
  return card(330, 148, 'Top languages in public repositories', `    <text x="22" y="31" font-size="18" font-weight="700" fill="#00f0ff">Top Languages</text>
${rows.join('\n') || '    <text x="22" y="60">No language data found.</text>'}`);
}

function activityCard(days) {
  const recent = days.slice(-31);
  const total = recent.reduce((sum, day) => sum + day.count, 0);
  const scale = 4 * Math.max(1, Math.ceil(Math.max(...recent.map(day => day.count)) / 4));
  const plot = recent.map(({ count }, i) => [56 + 844 * i / 30, 197 - 134 * count / scale]);
  const line = plot.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const grid = [0, 1, 2, 3, 4].map(i => {
    const y = 197 - 134 * i / 4;
    return `    <path d="M56 ${y}H900" stroke="#1e293b"/><text x="43" y="${y + 4}" text-anchor="end" font-size="11" fill="#94a3b8">${scale * i / 4}</text>`;
  });
  const marks = recent.map(({ date, count }, i) => {
    const [x, y] = plot[i];
    const label = monthDay.format(new Date(date));
    const tick = i % 5 === 0 ? `<text x="${x}" y="218" text-anchor="middle" font-size="11" fill="#94a3b8">${label}</text>` : '';
    return `    <circle cx="${x}" cy="${y}" r="3" fill="#f43f8e"><title>${label}: ${number.format(count)} contributions</title></circle>${tick}`;
  });
  return card(940, 235, `Contribution activity: ${number.format(total)} contributions over 31 days`, `    <text x="24" y="34" font-size="18" font-weight="700" fill="#00f0ff">CONTRIBUTION_SIGNAL_WAVE</text>
    <text x="916" y="34" text-anchor="end" fill="#94a3b8">${number.format(total)} contributions · 31 days</text>
${grid.join('\n')}
    <polygon points="56,197 ${line} 900,197" fill="#3b82f6" opacity="0.18"/>
    <polyline points="${line}" fill="none" stroke="#8b5cf6" stroke-width="2"/>
${marks.join('\n')}`);
}

async function main() {
  const user = process.env.GITHUB_USER || 'DhruvilPatel603';
  if (!/^[\da-z-]+$/i.test(user)) throw new Error('Invalid GitHub username');
  const data = await collect(user, process.env.GITHUB_TOKEN);
  const cards = {
    'github-stats.svg': statsCard(data),
    'github-streak.svg': streakCard(data.days),
    'top-languages.svg': languagesCard(data.languages),
    'contribution-activity.svg': activityCard(data.days),
  };

  for (const [filename, svg] of Object.entries(cards)) {
    await writeFile(new URL(`../assets/${filename}`, import.meta.url), svg);
  }
  console.log(`Rendered ${Object.keys(cards).length} cards from GitHub data.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
