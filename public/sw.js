self.addEventListener("push", event => {
  event.waitUntil(self.registration.showNotification("Bluetree", {
    body: event.data?.text() || "Check your chats", icon: "/small.png"
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil(clients.matchAll({type: "window", includeUncontrolled: true}).then(windows =>
    windows.length ? windows[0].focus() : clients.openWindow("/")
  ));
});
