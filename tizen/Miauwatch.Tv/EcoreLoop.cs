using System;
using System.Runtime.InteropServices;
using ElmSharp;
using Miauwatch.Native;

namespace Miauwatch.Tv
{
    /// <summary>Ecore's main loop as Miauwatch.Native's IMainLoop.</summary>
    sealed class EcoreLoop : IMainLoop
    {
        [DllImport("libecore.so.1")]
        static extern void ecore_animator_frametime_set(double frametime);

        [DllImport("libecore.so.1")]
        static extern double ecore_animator_frametime_get();

        /// <summary>
        /// Ecore's animator ticks at 30 fps by default on these TVs; React Native's animations
        /// expect the display's 60.
        /// </summary>
        public static string UseSixtyFps()
        {
            try
            {
                var before = ecore_animator_frametime_get();
                ecore_animator_frametime_set(1.0 / 60);
                return "animator frametime " + (before * 1000).ToString("0.0") + " ms -> " + (ecore_animator_frametime_get() * 1000).ToString("0.0") + " ms";
            }
            catch (Exception e)
            {
                return "animator frametime not set: " + e.Message;
            }
        }

        public void Post(Action action) => EcoreMainloop.PostAndWakeUp(action);

        public void RequestFrames(Func<bool> tick) => EcoreAnimator.AddAnimator(tick);
    }
}
