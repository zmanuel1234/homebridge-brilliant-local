import threading


class SinglePeerProcessor:
    last = None

    def __init__(self, socket_path=None, my_name=None, handler=None, client_class=None, loop=None):
        self.kw = dict(socket_path=socket_path, my_name=my_name)
        self.handler = handler
        self.callbacks = []
        self.connected = False
        SinglePeerProcessor.last = self

    async def start(self):
        self.connected = True

    def is_connected(self):
        return self.connected

    def add_reconnect_callback(self, callback):
        self.callbacks.append(callback)

    def fire_reconnect_from_another_thread(self):
        t = threading.Thread(target=lambda: [cb() for cb in self.callbacks])
        t.start()
        t.join()
