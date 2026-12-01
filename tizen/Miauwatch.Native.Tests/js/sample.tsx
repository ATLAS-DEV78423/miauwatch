// The bundle JsHostTests runs: a counter driven by the remote, with an animated bar.
import { useEffect, useRef, useState } from 'react';
import { Animated, AppRegistry, Easing, Text, useTVEventHandler, View } from 'react-native';

function Sample() {
  const [count, setCount] = useState(0);
  const offset = useRef(new Animated.Value(0)).current;
  useTVEventHandler(event => {
    if (event.eventType === 'right') setCount(c => c + 1);
  });
  useEffect(() => {
    Animated.timing(offset, {
      toValue: count * 100,
      duration: 100,
      easing: Easing.linear,
      useNativeDriver: true,
    }).start();
  }, [count, offset]);
  return (
    <View style={{ flexDirection: 'row', padding: 10, gap: 10 }}>
      <Text style={{ fontSize: 20 }}>{`Count ${count}`}</Text>
      <Animated.View
        style={{
          width: 50,
          height: 20,
          backgroundColor: '#fff',
          transform: [{ translateX: offset }],
        }}
      />
    </View>
  );
}

AppRegistry.registerComponent('main', () => Sample);
