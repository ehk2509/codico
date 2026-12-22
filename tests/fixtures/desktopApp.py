# A window for the desktop tests: a field, a button that greets whoever is in the field, and a label.
# --minimized: shown, then minimized at once (GTK registers a window with the accessibility bus once shown).
import sys, gi
gi.require_version('Gtk', '4.0')
from gi.repository import Gtk, GLib

def activate(app):
    window = Gtk.ApplicationWindow(application=app, title='Codico desktop test')
    window.set_default_size(160, 100)
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
    entry = Gtk.Entry()
    entry.update_property([Gtk.AccessibleProperty.LABEL], ['Name'])
    label = Gtk.Label(label='Nobody yet')
    button = Gtk.Button(label='Greet')
    def greet(_):
        label.set_text('Hello, ' + (entry.get_text() or 'nobody'))
    button.connect('clicked', greet)
    for child in (entry, button, label):
        box.append(child)
    window.set_child(box)
    window.present()
    if '--minimized' in sys.argv:
        GLib.timeout_add(30, lambda: (window.minimize(), False)[1])

app = Gtk.Application(application_id='dev.codico.DesktopTest')
app.connect('activate', activate)
app.run(sys.argv[:1])
