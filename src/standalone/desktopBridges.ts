/**
 * The programs that read and act on other applications' windows through each system's accessibility
 * interface: AT-SPI on Linux (Python with GObject), System Events on macOS (JavaScript for Automation),
 * UI Automation on Windows (PowerShell). Each takes one request, as base64 JSON in its first argument,
 * and prints one JSON answer. Elements are found by their path from the window (child indices), which
 * desktop.ts gets from `read` before it acts.
 *
 *   { op: 'windows' }                          → [{ id, app, title, pid, role }]
 *   { op: 'read', window, limit }              → { elements: [{ path, role, name, value?, states, actions }], more }
 *   { op: 'act', window, path, action, text? } → { ok, element? } or { error, detail }
 */

/** Linux: AT-SPI, which also works under Wayland. */
export const LINUX_BRIDGE = String.raw`
import sys, json, base64, time, warnings
warnings.filterwarnings('ignore')
def answer(value):
    sys.stdout.write(json.dumps(value))
    sys.stdout.flush()
    sys.exit(0)
try:
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi
except Exception as error:
    answer({'error': 'unavailable', 'detail': 'the accessibility library (python3-gi with AT-SPI) is not installed: ' + str(error)})
request = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
desktop = Atspi.get_desktop(0)
WINDOW_ROLES = ('frame', 'window', 'dialog', 'alert', 'file chooser')
STATES = [('focused', Atspi.StateType.FOCUSED, True), ('checked', Atspi.StateType.CHECKED, True),
          ('selected', Atspi.StateType.SELECTED, True), ('editable', Atspi.StateType.EDITABLE, True), ('expanded', Atspi.StateType.EXPANDED, True),
          ('hidden', Atspi.StateType.SHOWING, False)]

def windows():
    found = []
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        try:
            pid = app.get_process_id()
        except Exception:
            pid = 0
        for j in range(app.get_child_count()):
            node = app.get_child_at_index(j)
            if node is None or node.get_role_name() not in WINDOW_ROLES:
                continue
            found.append({'id': '%d:%d:%d' % (pid, i, j), 'app': app.get_name() or '', 'title': node.get_name() or '', 'pid': pid, 'role': node.get_role_name(), 'node': node})
    return found

def window_of(id):
    for item in windows():
        if item['id'] == id:
            return item['node']
    answer({'error': 'gone', 'detail': 'the window is not open any more'})

def text_of(node):
    # Through the interface classes: on the accessible itself, get_text is another method.
    try:
        if node.get_text_iface() is not None:
            return Atspi.Text.get_text(node, 0, Atspi.Text.get_character_count(node))
    except Exception:
        pass
    try:
        if node.get_value_iface() is not None:
            return str(Atspi.Value.get_current_value(node))
    except Exception:
        pass
    return None

def actions_of(node):
    try:
        action = node.get_action_iface()
        return [action.get_action_name(k) for k in range(action.get_n_actions())] if action is not None else []
    except Exception:
        return []

def describe(node, path):
    states = node.get_state_set()
    # GTK 4 says "sensitive" where others say "enabled".
    usable = states.contains(Atspi.StateType.ENABLED) or states.contains(Atspi.StateType.SENSITIVE)
    item = {'path': path, 'role': node.get_role_name(), 'name': node.get_name() or '',
            'states': ([] if usable else ['disabled']) + [name for name, state, present in STATES if states.contains(state) == present], 'actions': actions_of(node)}
    if node.get_editable_text_iface() is not None:
        item['actions'] = item['actions'] + ['type']
    value = text_of(node)
    if value is not None and value != item['name']:
        item['value'] = value[:500]
    return item

def read(window, limit):
    elements = []
    more = [0]
    def walk(node, path, depth):
        if depth > 40:
            return
        for i in range(node.get_child_count()):
            child = node.get_child_at_index(i)
            if child is None:
                continue
            here = path + [i]
            if len(elements) >= limit:
                more[0] += 1
            else:
                elements.append(describe(child, '/'.join(map(str, here))))
            walk(child, here, depth + 1)
    walk(window, [], 0)
    return {'elements': elements, 'more': more[0]}

def at(window, path):
    node = window
    for part in [int(p) for p in path.split('/') if p != '']:
        node = node.get_child_at_index(part) if part < node.get_child_count() else None
        if node is None:
            answer({'error': 'gone', 'detail': 'nothing is at ' + path + ' any more: read the window again'})
    return node

def act(window, path, kind, text):
    node = at(window, path)
    if kind == 'type':
        editable = node.get_editable_text_iface()
        if editable is None:
            answer({'error': 'refused', 'detail': 'it is not a field one can type in'})
        editable.set_text_contents(text)
    elif kind == 'focus':
        component = node.get_component_iface()
        if component is None or not component.grab_focus():
            answer({'error': 'refused', 'detail': 'it cannot take the focus'})
    else:
        names = actions_of(node)
        wanted = ['toggle', 'click', 'press', 'activate'] if kind == 'toggle' else ['click', 'press', 'activate', 'jump', 'open', 'toggle', 'select']
        chosen = next((names.index(name) for name in wanted if name in names), None)
        if chosen is None:
            answer({'error': 'refused', 'detail': 'it has no action to ' + kind + ' it' + (' (its actions: ' + ', '.join(names) + ')' if names else '')})
        node.get_action_iface().do_action(chosen)
    time.sleep(0.3)
    return {'ok': True, 'element': describe(node, path)}

op = request.get('op')
if op == 'windows':
    answer([{key: value for key, value in item.items() if key != 'node'} for item in windows()])
if op == 'read':
    answer(read(window_of(request['window']), int(request.get('limit', 300))))
if op == 'act':
    answer(act(window_of(request['window']), request['path'], request['action'], request.get('text', '')))
answer({'error': 'unknown', 'detail': 'unknown request ' + str(op)})
`;

/** macOS: System Events, which needs the Accessibility permission for the terminal. */
export const MAC_BRIDGE = String.raw`
function run(argv) {
    const decoded = $.NSString.alloc.initWithDataEncoding($.NSData.alloc.initWithBase64EncodedStringOptions(argv[0], 0), $.NSUTF8StringEncoding).js;
    const request = JSON.parse(decoded);
    const events = Application('System Events');
    const safe = (read, fallback) => { try { const value = read(); return value === null || value === undefined ? fallback : value; } catch (error) { return fallback; } };
    const role = element => String(safe(() => element.role(), 'AXUnknown')).replace(/^AX/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
    const windows = () => {
        const found = [];
        for (const process of events.applicationProcesses.whose({ backgroundOnly: false })()) {
            const pid = safe(() => process.unixId(), 0);
            safe(() => process.windows(), []).forEach((window, index) => found.push({ id: pid + ':' + index, app: safe(() => process.name(), ''), title: safe(() => window.name(), ''), pid, role: 'window', node: window }));
        }
        return found;
    };
    const windowOf = id => { const found = windows().find(item => item.id === id); if (!found) { throw new Error('gone: the window is not open any more'); } return found.node; };
    const describe = (element, path) => {
        const name = safe(() => element.name(), '') || safe(() => element.description(), '') || safe(() => element.title(), '');
        const value = safe(() => element.value(), null);
        const actions = safe(() => element.actions().map(action => action.name()), []).map(action => ({ AXPress: 'click', AXConfirm: 'confirm', AXShowMenu: 'menu', AXIncrement: 'increment', AXDecrement: 'decrement' }[action] || action));
        const states = [];
        if (safe(() => element.enabled(), true) === false) { states.push('disabled'); }
        if (safe(() => element.focused(), false) === true) { states.push('focused'); }
        if (safe(() => element.selected(), false) === true) { states.push('selected'); }
        const item = { path, role: role(element), name: String(name || ''), states, actions };
        if (/text field|text area|combo box/.test(item.role)) { item.actions.push('type'); }
        if (value !== null && typeof value !== 'object' && String(value) !== item.name) { item.value = String(value).slice(0, 500); }
        return item;
    };
    try {
        if (request.op === 'windows') { return JSON.stringify(windows().map(({ node, ...rest }) => rest)); }
        const window = windowOf(request.window);
        const all = window.entireContents();
        if (request.op === 'read') {
            const limit = request.limit || 300;
            return JSON.stringify({ elements: all.slice(0, limit).map((element, index) => describe(element, String(index))), more: Math.max(0, all.length - limit) });
        }
        if (request.op === 'act') {
            const element = all[Number(request.path)];
            if (!element) { return JSON.stringify({ error: 'gone', detail: 'nothing is at ' + request.path + ' any more: read the window again' }); }
            if (request.action === 'type') { element.value = request.text || ''; }
            else if (request.action === 'focus') { element.focused = true; }
            else {
                const names = safe(() => element.actions().map(action => action.name()), []);
                if (!names.includes('AXPress')) { return JSON.stringify({ error: 'refused', detail: 'it has no action to ' + request.action + ' it' + (names.length ? ' (its actions: ' + names.join(', ') + ')' : '') }); }
                element.actions.byName('AXPress').perform();
            }
            delay(0.3);
            return JSON.stringify({ ok: true, element: describe(element, request.path) });
        }
        return JSON.stringify({ error: 'unknown', detail: 'unknown request ' + request.op });
    } catch (error) {
        const text = String(error && error.message || error);
        if (/-1719|-25211|assistive access|not allowed/i.test(text)) { return JSON.stringify({ error: 'permission', detail: text }); }
        return JSON.stringify({ error: /^gone/.test(text) ? 'gone' : 'failed', detail: text.replace(/^gone: /, '') });
    }
}
`;

/**
 * Windows: UI Automation. One result is written at the end (exit inside a function does not end a script
 * run this way), lists stay lists (-InputObject), and what goes wrong is thrown and answered once.
 */
export const WINDOWS_BRIDGE = String.raw`
param([string]$Encoded)
$ErrorActionPreference = 'Stop'
function Fail($kind, $detail) { throw [System.InvalidOperationException]::new("$($kind): $detail") }
function Children($element) {
    $list = New-Object System.Collections.ArrayList
    $child = $Walker.GetFirstChild($element)
    while ($null -ne $child) { [void]$list.Add($child); $child = $Walker.GetNextSibling($child) }
    Write-Output -NoEnumerate $list
}
function AllWindows {
    $found = New-Object System.Collections.ArrayList
    $index = 0
    foreach ($window in (Children ([System.Windows.Automation.AutomationElement]::RootElement))) {
        $current = $window.Current
        if ($current.Name) {
            $app = ''
            try { $app = (Get-Process -Id $current.ProcessId -ErrorAction Stop).ProcessName } catch { }
            [void]$found.Add([pscustomobject]@{ id = "$($current.ProcessId):$index"; app = $app; title = [string]$current.Name; pid = [int]$current.ProcessId; role = [string]$current.LocalizedControlType; node = $window })
        }
        $index++
    }
    Write-Output -NoEnumerate $found
}
function WindowOf($id) {
    foreach ($item in (AllWindows)) { if ($item.id -eq $id) { return $item.node } }
    Fail 'gone' 'the window is not open any more'
}
function Pattern($element, $pattern) { $found = $null; if ($element.TryGetCurrentPattern($pattern, [ref]$found)) { return $found }; return $null }
function Describe($element, $path) {
    $current = $element.Current
    $role = ($current.ControlType.ProgrammaticName -replace '^ControlType\.', '') -creplace '([a-z])([A-Z])', '$1 $2'
    $states = New-Object System.Collections.ArrayList
    $actions = New-Object System.Collections.ArrayList
    if (-not $current.IsEnabled) { [void]$states.Add('disabled') }
    if ($current.HasKeyboardFocus) { [void]$states.Add('focused') }
    if ($current.IsOffscreen) { [void]$states.Add('hidden') }
    if (Pattern $element ([System.Windows.Automation.InvokePattern]::Pattern)) { [void]$actions.Add('click') }
    $toggle = Pattern $element ([System.Windows.Automation.TogglePattern]::Pattern)
    if ($toggle) { [void]$actions.Add('toggle'); if ([string]$toggle.Current.ToggleState -eq 'On') { [void]$states.Add('checked') } }
    $select = Pattern $element ([System.Windows.Automation.SelectionItemPattern]::Pattern)
    if ($select) { [void]$actions.Add('select'); if ($select.Current.IsSelected) { [void]$states.Add('selected') } }
    $value = Pattern $element ([System.Windows.Automation.ValuePattern]::Pattern)
    if ($value -and -not $value.Current.IsReadOnly) { [void]$actions.Add('type') }
    $item = [ordered]@{ path = $path; role = $role.ToLower(); name = [string]$current.Name; states = @($states); actions = @($actions) }
    if ($value) {
        $text = [string]$value.Current.Value
        if ($text -ne $item.name) { $item.value = $text.Substring(0, [Math]::Min(500, $text.Length)) }
    }
    return $item
}
function ReadWindow($window, $limit) {
    $elements = New-Object System.Collections.ArrayList
    $more = 0
    $stack = New-Object System.Collections.Stack
    $stack.Push(@($window, '', 0))
    while ($stack.Count -gt 0) {
        $entry = $stack.Pop()
        if ($entry[1]) {
            if ($elements.Count -ge $limit) { $more++ } else { [void]$elements.Add((Describe $entry[0] $entry[1])) }
        }
        if ($entry[2] -gt 40) { continue }
        $children = Children $entry[0]
        for ($i = $children.Count - 1; $i -ge 0; $i--) {
            $path = if ($entry[1]) { "$($entry[1])/$i" } else { "$i" }
            $stack.Push(@($children[$i], $path, $entry[2] + 1))
        }
    }
    return @{ elements = @($elements); more = $more }
}
function At($window, $path) {
    $element = $window
    foreach ($part in ($path -split '/')) {
        if ($part -eq '') { continue }
        $children = Children $element
        if ([int]$part -ge $children.Count) { Fail 'gone' "nothing is at $path any more: read the window again" }
        $element = $children[[int]$part]
    }
    return $element
}
function Act($window, $path, $action, $text) {
    $element = At $window $path
    switch ($action) {
        'type' { $value = Pattern $element ([System.Windows.Automation.ValuePattern]::Pattern); if (-not $value) { Fail 'refused' 'it is not a field one can type in' }; $value.SetValue([string]$text) }
        'focus' { $element.SetFocus() }
        'toggle' {
            $toggle = Pattern $element ([System.Windows.Automation.TogglePattern]::Pattern)
            if ($toggle) { $toggle.Toggle() } else { $invoke = Pattern $element ([System.Windows.Automation.InvokePattern]::Pattern); if (-not $invoke) { Fail 'refused' 'it has no action to toggle it' }; $invoke.Invoke() }
        }
        default {
            $invoke = Pattern $element ([System.Windows.Automation.InvokePattern]::Pattern)
            $select = Pattern $element ([System.Windows.Automation.SelectionItemPattern]::Pattern)
            $toggle = Pattern $element ([System.Windows.Automation.TogglePattern]::Pattern)
            if ($invoke) { $invoke.Invoke() } elseif ($select) { $select.Select() } elseif ($toggle) { $toggle.Toggle() } else { Fail 'refused' "it has no action to $action it" }
        }
    }
    Start-Sleep -Milliseconds 300
    return [ordered]@{ ok = $true; element = (Describe $element $path) }
}
$result = $null
try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $Walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Encoded)) | ConvertFrom-Json
    switch ($request.op) {
        'windows' { $result = @(foreach ($item in (AllWindows)) { [ordered]@{ id = $item.id; app = $item.app; title = $item.title; pid = $item.pid; role = $item.role } }) }
        'read' { $result = ReadWindow (WindowOf $request.window) ([int]$request.limit) }
        'act' { $result = Act (WindowOf $request.window) ([string]$request.path) ([string]$request.action) ([string]$request.text) }
        default { $result = @{ error = 'unknown'; detail = "unknown request $($request.op)" } }
    }
} catch {
    $message = $_.Exception.Message
    if ($message -match '^(gone|refused): (.*)$') { $result = @{ error = $Matches[1]; detail = $Matches[2] } }
    elseif ($message -match 'UIAutomation') { $result = @{ error = 'unavailable'; detail = 'UI Automation could not be loaded: ' + $message } }
    else { $result = @{ error = 'failed'; detail = $message } }
}
[Console]::Out.Write((ConvertTo-Json -InputObject $result -Depth 6 -Compress))
`;
