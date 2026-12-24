// Android: keeps the newest intent as the activity's intent, so a link opened while the app's process is gone reaches
// the app. MainActivity is `singleTask`: when the process has died but its task is still in recents, Android
// recreates the activity with the task's *old* intent and hands the new one to onNewIntent. React Native forwards
// that only as a `url` event, sent before the app listens, and `Linking.getInitialURL()` reads `getIntent()`: so the
// old link (or none) won and the new one was dropped. Setting the intent makes getInitialURL see the new link. A warm
// link is unchanged: the `url` event still navigates, and getInitialURL is only read once at start.
const { withMainActivity } = require('expo/config-plugins');

const OVERRIDE = `
  // plugins/withNewIntent: Linking.getInitialURL() reads getIntent(); keep it the newest (see the plugin).
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
  }
`;

module.exports = function withNewIntent(config) {
  return withMainActivity(config, (c) => {
    if (c.modResults.language !== 'kt') throw new Error('withNewIntent: expected a Kotlin MainActivity');
    let src = c.modResults.contents;
    if (src.includes('plugins/withNewIntent')) return c;
    if (src.includes('fun onNewIntent')) throw new Error('withNewIntent: MainActivity already overrides onNewIntent; check the plugin');
    if (!src.includes('import android.content.Intent')) src = src.replace(/^(package [^\n]+\n)/, '$1\nimport android.content.Intent\n');
    const end = src.lastIndexOf('}');
    if (end < 0 || !src.includes('class MainActivity')) throw new Error('withNewIntent: MainActivity no longer matches the template; check the plugin');
    c.modResults.contents = `${src.slice(0, end).trimEnd()}\n${OVERRIDE}}\n`;
    return c;
  });
};
