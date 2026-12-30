interface WebAppInstallPrompt extends Event {
  prompt(): Promise<unknown>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export function bindAppInstall(): void {
  const button = document.querySelector<HTMLButtonElement>('#installApp');
  const dialog = document.querySelector<HTMLDialogElement>('#installDialog');
  const appleInstructions = document.getElementById('installApple');
  const androidInstructions = document.getElementById('installAndroid');
  if (!button || !dialog || !appleInstructions || !androidInstructions) return;

  const browser = navigator as Navigator & { standalone?: boolean };
  const isAppleMobile = /iPad|iPhone|iPod/.test(browser.userAgent) ||
    (/Macintosh/.test(browser.userAgent) && browser.maxTouchPoints > 1);
  const isAndroid = /Android/.test(browser.userAgent);
  if (browser.standalone || window.matchMedia('(display-mode: standalone), (display-mode: minimal-ui)').matches) return;

  let prompt: WebAppInstallPrompt | undefined;
  let installed = false;
  const updateButton = () => {
    button.hidden = installed || !(prompt || isAppleMobile || isAndroid);
  };

  appleInstructions.hidden = !isAppleMobile;
  androidInstructions.hidden = !isAndroid;
  updateButton();

  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    prompt = event as WebAppInstallPrompt;
    updateButton();
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    prompt = undefined;
    updateButton();
  });

  button.addEventListener('click', async () => {
    const availablePrompt = prompt;
    if (!availablePrompt) {
      dialog.showModal();
      return;
    }

    prompt = undefined;
    try {
      await availablePrompt.prompt();
      installed = (await availablePrompt.userChoice).outcome === 'accepted';
    } catch {
      if (isAppleMobile || isAndroid) dialog.showModal();
    }
    updateButton();
  });
}
