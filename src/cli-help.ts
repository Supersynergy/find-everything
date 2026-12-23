import {spaceHelp} from './space-command';
import {REMOTE_HELP} from './remote-cli';

export const helpTopics=['getting-started','search','index','indexes','server','serve','mcp','remote','space','snapshot','output','semantic','content','instantfind','maintenance','status','completions'];
export function commandHelp(topic:string,subtopic?:string):string {
  if(topic==='space')return spaceHelp(subtopic);
  if(topic==='remote')return REMOTE_HELP;
  switch(topic){
    case 'getting-started':case 'index':case 'indexes': return `Build or list a saved filename index
  fe index /srv/project --name project --preset project
  fe indexes --json
  fe prepare --index project
  fe search 'report ext:pdf' --index project --snapshot
  fe indexes remove project        forgets the profile, keeps files and cache

Use project to honor ignore files; use folder to include ignored entries.
Examples use an explicitly chosen folder. No full-disk scan is scheduled by these commands.
`;
    case 'search':case 'explain':case 'snapshot': return `Search existing paths; no model needed
  fe search 'report ext:pdf in:documents sort:new' --index project --snapshot
  fe search 'type:video dm:week sort:new' --index project --json
  fe search 'ext:pdf dc:today' --index project --json
  fe search --query '-literal-name' --literal --index project --null
  fe explain 'report ext:pdf' --index project --json
  fe query-help --json             supported fields, examples and limits

Use --limit/--offset for pages; with JSON, compare snapshotId across pages.
Path/filename search does not read document contents. Dates or sizes can be
missing until explicitly prepared with fe properties. Use fe help content for text.
`;
    case 'server':case 'serve':case 'mcp': return `Choose the server interface
  fe remote server -- search 'invoice' --index archive --json
  fe remote server -- space tree /srv --depth 2
  fe serve --socket auto --idle-seconds 60
  fe serve --port 39217                  binds 127.0.0.1 only
  fe mcp                                 private local stdio integration

SSH is the simplest option for another machine: fe runs only for the command.
Use an SSH tunnel if you already run the token-protected HTTP API. No public
bind, anonymous access, custom daemon or file transfer is needed for fe remote.
On Linux, use explicit index refreshes unless you supply your own scheduler;
the native FSEvents watcher is macOS-specific. See fe help remote.
`;
    case 'output':return `Shell and program output
  fe search 'ext:png' --index photos --null
  fe space find /srv --ext png --null
  fe space top /srv --min-size 1GiB --json
  fe space tree /srv --depth 3 --json

Use --null for paths with tabs/newlines, or --json for structured data. Do
not parse the human-readable tree as paths. A space result includes complete,
skip counts, and a reason when a scan or content-read budget was reached.
`;
    case 'semantic':return `Optional sound similarity
  fe semantic status
  fe semantic setup
  fe semantic index --index NAME --seconds 30
  fe search '(Hund bellen)' --index NAME --json

Setup downloads the pinned model/runtime. Ordinary filename and storage
commands do not depend on it. No model is loaded by default.
`;
    case 'content':case 'instantfind':return `Optional document text and meaning
  fe content status --index NAME
  fe content index --index NAME --max-files 100 --seconds 10
  fe search 'content:"quarterly revenue" ext:pdf' --index NAME
  fe instantfind status --index NAME
  fe instantfind setup --model PATH --python PATH
  fe instantfind index --index NAME

Text indexing is explicit. Vision OCR is opt-in on macOS. Meaning search
requires a separately configured local runtime; filename search does not.
`;
    case 'maintenance':case 'watch':case 'prepare':case 'properties':case 'reconcile':case 'catch-up':case 'journal':case 'compact': return `Index maintenance
  fe status --json
  fe prepare --index NAME --rows 1000000 --seconds 20
  fe prepare --status --index NAME   read-only progress of a running preparation
  fe properties --index NAME --max-files 500 --seconds 10
  fe properties --created --index NAME   resume native macOS creation dates until pending=false
  fe journal --index NAME
  fe catch-up 2h --index NAME
  fe reconcile --index NAME      explicitly traverses configured roots

Prepare reads saved paths. Properties read metadata. Catch-up uses the
macOS journal. Reconcile is an explicit scan, not a background default.
`;
    case 'status':return `Check dependencies and index health: fe status --json
List saved indexes: fe indexes --json
Show an explanation for matching and incomplete coverage: fe explain QUERY --index NAME --json
`;
    case 'completions':return `Generate a completion script: fe completions bash|zsh|fish
Review and source it in your shell if desired. The command writes to stdout only.
`;
    default:throw Error('Unknown help topic: '+topic+'. Available: '+helpTopics.join(', '));
  }
}
